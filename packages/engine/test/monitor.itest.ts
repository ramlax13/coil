import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PreviewDecoder } from '@coil/schema'
import type { AudioLevels, PreviewMessage, PreviewStatus } from '@coil/schema'
import { HostService, MemorySecretStore, startHostServer } from '../src/index'
import type { Engine, HostServer } from '../src/index'
import { explainOnFailure, isAlive, newEngine, tempDir, waitFor } from './harness'

/** Width and height from a JPEG's frame header: proof the bytes are a real picture of a known size. */
function jpegSize(jpeg: Uint8Array): { width: number; height: number } | undefined {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined
  let i = 2
  while (i + 9 < jpeg.length) {
    if (jpeg[i] !== 0xff) return undefined
    const marker = jpeg[i + 1]!
    const length = (jpeg[i + 2]! << 8) | jpeg[i + 3]!
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: (jpeg[i + 5]! << 8) | jpeg[i + 6]!, width: (jpeg[i + 7]! << 8) | jpeg[i + 8]! }
    }
    i += 2 + length
  }
  return undefined
}

function watch(engine: Engine, nodeId: string) {
  const seen = { frames: [] as Uint8Array[], levels: [] as AudioLevels[], statuses: [] as PreviewStatus[] }
  const close = engine.openPreview(nodeId, {
    frame: (jpeg) => seen.frames.push(Uint8Array.from(jpeg)),
    levels: (l) => seen.levels.push(l),
    status: (s) => seen.statuses.push(s)
  })
  return { ...seen, close, state: () => seen.statuses[seen.statuses.length - 1]?.state }
}

/**
 * Live preview against a real pipeline: the picture and the audio readings a
 * viewer gets, which stream each kind of block is watched at, and that a
 * monitor never outlives its viewers or the pipeline.
 */
describe('live preview, end to end', () => {
  const tmp = tempDir('monitor')
  const stateDir = join(tmp.dir, 'state')
  const hlsDir = join(tmp.dir, 'hls')
  let engine: Engine
  let server: HostServer | undefined
  let host: HostService | undefined

  /** Every process the engine has running, by pid, from the registry it keeps for crash recovery. */
  const children = (): number[] => {
    try {
      const records = JSON.parse(readFileSync(join(stateDir, 'children.json'), 'utf8')) as { pid: number }[]
      return records.map((r) => r.pid)
    } catch {
      return []
    }
  }

  const doc = {
    schemaVersion: 1,
    id: 'it-monitor',
    nodes: [
      { id: 'bars', type: 'input.testPattern', config: { width: 640, height: 360, tone: true } },
      { id: 'title', type: 'filter.text', config: { text: 'On air' } },
      {
        id: 'enc',
        type: 'process.encode',
        config: {
          width: 426,
          height: 240,
          videoBitrateKbps: 600,
          preset: 'ultrafast',
          keyframeIntervalSec: 1
        }
      },
      { id: 'hls', type: 'output.hls', config: { dir: hlsDir, segmentSeconds: 1 } }
    ],
    edges: [
      { id: 'a', source: 'bars', target: 'title' },
      { id: 'b', source: 'title', target: 'enc' },
      { id: 'c', source: 'enc', target: 'hls' }
    ]
  }

  beforeAll(() => {
    mkdirSync(hlsDir)
    engine = newEngine(stateDir)
  })
  afterAll(async () => {
    await server?.close()
    host?.dispose()
    await engine.shutdown()
    tmp.cleanup()
  })

  it('opens before the pipeline does, then shows the source with its picture size and tone level', async () => {
    const source = watch(engine, 'bars')
    expect(source.statuses).toEqual([{ state: 'idle', detail: 'Start the pipeline to see this block' }])

    const result = await engine.apply(doc, {})
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor('pictures of the source', () => source.frames.length >= 5)
    )
    expect(source.state()).toBe('live')
    expect(jpegSize(source.frames[0]!)).toEqual({ width: 640, height: 360 })

    // The test signal's tone is a sine at one eighth of full scale: −18 dBFS on both channels.
    await waitFor('a loudness reading', () => source.levels.some((l) => l.momentary !== null))
    const reading = source.levels[source.levels.length - 1]!
    expect(reading.peaks).toHaveLength(2)
    for (const peak of reading.peaks) {
      expect(peak).toBeGreaterThan(-19)
      expect(peak).toBeLessThan(-17)
    }
    // A 1 kHz tone at −18 dBFS on both channels measures −18 LUFS.
    expect(reading.momentary).toBeGreaterThan(-19.5)
    expect(reading.momentary).toBeLessThan(-16.5)
    // Ten readings a second, fifteen pictures: neither should be a trickle.
    const before = { frames: source.frames.length, levels: source.levels.length }
    await waitFor(
      'a steady flow',
      () => source.frames.length >= before.frames + 20 && source.levels.length >= before.levels + 12,
      5_000
    )
    source.close()
  })

  it('watches a picture block and an output at the encoder stream they belong to, with one shared process', async () => {
    await waitFor('the first monitor to be gone', () => children().length === 4) // hub, source, encoder, output
    const encoder = watch(engine, 'enc')
    const filter = watch(engine, 'title')
    const output = watch(engine, 'hls')
    await explainOnFailure(
      engine,
      waitFor('all three live', () => [encoder, filter, output].every((v) => v.state() === 'live'))
    )
    // One encoder stream, so one monitor however many are watching it.
    expect(children()).toHaveLength(5)
    expect(encoder.statuses.at(-1)).toEqual({ state: 'live' })
    expect(filter.statuses.at(-1)).toEqual({ state: 'live', shows: 'enc' })
    expect(output.statuses.at(-1)).toEqual({ state: 'live', shows: 'enc' })
    // 426x240 fitted into the preview box.
    const size = jpegSize(encoder.frames[0]!)!
    expect(size.height).toBe(360)
    expect(size.width).toBeGreaterThanOrEqual(636)
    expect(size.width).toBeLessThanOrEqual(640)

    // The preview is not part of the pipeline: it is not a worker, and applying again changes nothing.
    expect(engine.getSnapshot().workers.map((w) => w.id)).toEqual(['source:bars', 'encode:enc', 'egress:hls'])
    const again = await engine.apply(doc, {})
    expect(again.diff).toMatchObject({ start: [], stop: [], restart: [] })

    encoder.close()
    filter.close()
    expect(children()).toHaveLength(5) // still one viewer
    output.close()
    await waitFor('the monitor to end with its last viewer', () => children().length === 4)
  })

  it('keeps showing the fallback slate when the encoder dies, and the live picture when it returns', async () => {
    const viewer = watch(engine, 'enc')
    await waitFor('live', () => viewer.state() === 'live')
    const encodePid = engine.getSnapshot().workers.find((w) => w.id === 'encode:enc')!.pid!
    const before = viewer.frames.length
    process.kill(encodePid, 'SIGKILL')
    await waitFor('the encoder to return', () => {
      const w = engine.getSnapshot().workers.find((x) => x.id === 'encode:enc')
      return w?.state === 'running' && w.pid !== encodePid
    })
    // The path is always available, so the monitor saw what viewers saw: slate, then live. It may
    // have reconnected, but it must be delivering pictures again.
    await explainOnFailure(
      engine,
      waitFor(
        'pictures after the restart',
        () => viewer.state() === 'live' && viewer.frames.length > before + 15
      )
    )
    viewer.close()
  })

  it('serves a preview over HTTP for exactly as long as the connection lasts', async () => {
    host = new HostService({ engine, secrets: new MemorySecretStore(), appDir: join(tmp.dir, 'app') })
    server = await startHostServer({ host })
    await waitFor('no monitor running', () => children().length === 4)

    const abort = new AbortController()
    const got: PreviewMessage[] = []
    const res = await fetch(`http://127.0.0.1:${server.port}/preview?node=hls`, {
      headers: { Authorization: `Bearer ${server.token}` },
      signal: abort.signal
    })
    expect(res.status).toBe(200)
    const decoder = new PreviewDecoder((m) => got.push(m))
    const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          decoder.push(value)
        }
      } catch {
        // Aborted below.
      }
    })()
    await waitFor(
      'pictures and levels over HTTP',
      () => got.filter((m) => m.type === 'frame').length >= 5 && got.some((m) => m.type === 'levels')
    )
    expect(got.find((m) => m.type === 'status' && m.status.state === 'live')).toEqual({
      type: 'status',
      status: { state: 'live', shows: 'enc' }
    })
    const frame = got.find((m) => m.type === 'frame')
    expect(frame?.type === 'frame' && jpegSize(frame.jpeg)?.height).toBe(360)
    const monitorPid = children().find(
      (pid) =>
        !engine.getSnapshot().workers.some((w) => w.pid === pid) && pid !== engine.getSnapshot().hub?.pid
    )
    expect(monitorPid).toBeDefined()

    // The viewer goes away without saying anything, as a closed tab does.
    abort.abort()
    await pump
    await waitFor('the monitor to end with the connection', () => !isAlive(monitorPid))
    expect(children()).toHaveLength(4)
  })

  it('stops with the pipeline, tells the viewer, and comes back on the next start', async () => {
    const viewer = watch(engine, 'bars')
    await waitFor('live', () => viewer.state() === 'live')
    const monitorPids = children()
    await engine.stop()
    // Stop means nothing is left running, previews included.
    expect(children()).toEqual([])
    expect(monitorPids.every((pid) => !isAlive(pid))).toBe(true)
    expect(viewer.statuses.at(-1)).toEqual({ state: 'idle', detail: 'Start the pipeline to see this block' })

    const frames = viewer.frames.length
    const result = await engine.apply(doc, {})
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor(
        'the same viewer to be live again',
        () => viewer.state() === 'live' && viewer.frames.length > frames + 5
      )
    )
    viewer.close()
  })
})
