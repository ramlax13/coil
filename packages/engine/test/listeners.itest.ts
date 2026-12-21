import { execFile } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { freeUdpPort } from '../src/hub/ports'
import { callHost, HostService, MemorySecretStore } from '../src/index'
import type { Engine } from '../src/index'
import { allRunning, binaries, explainOnFailure, newEngine, tempDir, waitFor, worker } from './harness'

const FFMPEG = binaries.ffmpeg!
const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')

/** What a receiver finds at an address: the kinds of stream and the picture width, or nothing. */
const receive = (url: string): Promise<string[]> =>
  new Promise((resolve) => {
    execFile(
      FFPROBE,
      ['-v', 'error', '-show_entries', 'stream=codec_type,width', '-of', 'csv=p=0', url],
      { windowsHide: true, timeout: 20_000 },
      // ffprobe lists an MPEG-TS stream once under its program and once on its own.
      (_err, stdout) => resolve([...new Set(stdout.split(/\r?\n/).filter(Boolean))].sort())
    )
  })

/**
 * An output that receivers call in to (pull-style delivery): served by the hub
 * itself, so the test is a real SRT caller using the address the app hands out.
 */
describe('SRT for receivers, end to end', () => {
  const tmp = tempDir('listeners')
  const recordings = join(tmp.dir, 'rec')
  const secrets = { feed: 'let-me-in' }
  let engine: Engine
  let host: HostService
  let port: number

  const doc = (withFeed: boolean) => ({
    schemaVersion: 1,
    id: 'it-listeners',
    nodes: [
      { id: 'bars', type: 'input.testPattern', config: { width: 640, height: 360 } },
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
      { id: 'rec', type: 'output.record', config: { dir: recordings } },
      ...(withFeed
        ? [
            {
              id: 'feed',
              type: 'output.srtListen',
              config: { port, exposure: 'local', streamKey: { $secret: 'feed' } }
            }
          ]
        : [])
    ],
    edges: [
      { id: 'a', source: 'bars', target: 'enc' },
      { id: 'b', source: 'enc', target: 'rec' },
      ...(withFeed ? [{ id: 'c', source: 'enc', target: 'feed' }] : [])
    ]
  })

  beforeAll(async () => {
    mkdirSync(recordings)
    port = await freeUdpPort()
    engine = newEngine(join(tmp.dir, 'state'))
    host = new HostService({ engine, secrets: new MemorySecretStore(secrets), appDir: join(tmp.dir, 'app') })
  })
  afterAll(async () => {
    host.dispose()
    await engine.shutdown()
    tmp.cleanup()
  })

  it('can be added to a running pipeline without restarting anything', async () => {
    const started = await engine.apply(doc(false), secrets)
    expect(started.ok, JSON.stringify(started.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor('the pipeline running', () => allRunning(engine, ['encode:enc', 'egress:rec']), 60_000)
    )
    expect(await callHost(host, 'listener.address', { nodeId: 'feed' })).toBeNull()
    const pids = ['encode:enc', 'egress:rec'].map((id) => worker(engine.getSnapshot(), id).pid)

    const added = await engine.apply(doc(true), secrets)
    expect(added.ok, JSON.stringify(added.diagnostics)).toBe(true)
    expect(added.diff).toMatchObject({ start: [], stop: [], restart: [], settings: ['feed'] })
    await waitFor(
      'the output to be ready for receivers',
      () => engine.getSnapshot().nodes.feed?.state === 'running'
    )
    expect(engine.getSnapshot().nodes.feed?.detail).toBe('Receivers can connect')
    // The encoder and the recording went on untouched while the hub was told about the new receiver.
    expect(['encode:enc', 'egress:rec'].map((id) => worker(engine.getSnapshot(), id).pid)).toEqual(pids)
    expect(allRunning(engine, ['encode:enc', 'egress:rec'])).toBe(true)
  })

  it('sends the stream to a receiver that calls in with the address the app gives out', async () => {
    const address = await callHost(host, 'listener.address', { nodeId: 'feed' })
    expect(address?.url).toBe(`srt://127.0.0.1:${port}?streamid=read:stage/enc:feed:let-me-in`)
    expect(await receive(address!.url)).toEqual(['audio', 'video,426'])
  })

  it('serves several receivers at once', async () => {
    const { url } = (await callHost(host, 'listener.address', { nodeId: 'feed' }))!
    const all = await Promise.all([receive(url), receive(url), receive(url)])
    for (const found of all) expect(found).toEqual(['audio', 'video,426'])
  })

  it('turns away a receiver with the wrong key, or asking for another stream', async () => {
    const { url } = (await callHost(host, 'listener.address', { nodeId: 'feed' }))!
    expect(await receive(url.replace('let-me-in', 'guess'))).toEqual([])
    // The key is good for the one stream it was made for.
    expect(await receive(url.replace('stage/enc', 'src/bars'))).toEqual([])
    // And it cannot publish.
    expect(await receive(url.replace('streamid=read', 'streamid=publish'))).toEqual([])
  })

  it('shows the on-air key until a new key is applied, and invalidates the old address', async () => {
    const first = await callHost(host, 'listener.address', { nodeId: 'feed' })
    const rotated = { feed: 'standby+key&rotation%' }
    await callHost(host, 'secrets.set', { id: 'feed', value: rotated.feed })
    expect(engine.plan(doc(true), rotated).diff?.settings).toEqual(['feed'])
    expect(await callHost(host, 'listener.address', { nodeId: 'feed' })).toEqual(first)
    const before = engine.getSnapshot().workers.map((w) => w.pid)
    expect((await callHost(host, 'engine.apply', { doc: doc(true) })).ok).toBe(true)
    const second = await callHost(host, 'listener.address', { nodeId: 'feed' })
    expect(second?.url).toContain(encodeURIComponent(rotated.feed))
    expect(await receive(second!.url)).toEqual(['audio', 'video,426'])
    expect(await receive(first!.url)).toEqual([])
    expect(engine.getSnapshot().workers.map((w) => w.pid)).toEqual(before)
  })
})
