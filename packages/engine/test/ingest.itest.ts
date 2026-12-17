import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { freeTcpPort } from '../src/hub/ports'
import { ingestAddress } from '../src/index'
import type { Engine } from '../src/index'
import {
  allRunning,
  newEngine,
  Platform,
  publishTestPattern,
  sleep,
  tempDir,
  waitFor,
  worker
} from './harness'

/**
 * Design §5.3, second row: when the source (OBS) drops, the destinations must
 * see a slate, not an ended stream, and live video must resume when it returns.
 * Also the ingest security model: a key is required, and only the right one works.
 */
describe('RTMP ingest and source loss', () => {
  const tmp = tempDir('ingest')
  const KEY = 'correct-horse-battery'
  let engine: Engine
  let platform: Platform
  let ingestUrl: (key: string) => string
  let obs: ReturnType<typeof publishTestPattern> | undefined

  beforeAll(async () => {
    platform = await Platform.start(tmp.dir)
    engine = newEngine(tmp.dir + '/state')
    const port = await freeTcpPort()
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-ingest',
        nodes: [
          {
            id: 'obs',
            type: 'input.rtmpListen',
            config: { port, exposure: 'local', streamKey: { $secret: 'ingest' } }
          },
          {
            id: 'enc',
            type: 'process.encode',
            config: { width: 426, height: 240, videoBitrateKbps: 600, preset: 'ultrafast' }
          },
          {
            id: 'out',
            type: 'output.rtmp',
            config: { url: platform.server(), streamKey: { $secret: 'dest' } }
          }
        ],
        edges: [
          { id: 'e1', source: 'obs', target: 'enc' },
          { id: 'e2', source: 'enc', target: 'out' }
        ]
      },
      { ingest: KEY, dest: 'stream' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    const info = engine.getSnapshot().ingests[0]!
    ingestUrl = (key) => {
      const a = ingestAddress(info, '127.0.0.1', key)
      return `${a.server}/${a.streamKey}`
    }
  })
  afterAll(async () => {
    await obs?.stop()
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('waits for the encoder, and says so', async () => {
    await waitFor('hub ready', () => engine.getSnapshot().hub?.state === 'running')
    const snapshot = engine.getSnapshot()
    expect(snapshot.nodes.obs).toMatchObject({
      state: 'waiting',
      detail: 'Waiting for the encoder to connect'
    })
    expect(worker(snapshot, 'encode:enc')).toMatchObject({
      state: 'waiting',
      waitingFor: 'the encoder to connect'
    })
    expect(worker(snapshot, 'egress:out').state).toBe('waiting')
    expect(JSON.stringify(snapshot)).not.toContain(KEY)
    const config = readFileSync(join(tmp.dir, 'state', 'hub', 'mediamtx.json'), 'utf8')
    expect(config).not.toContain(KEY)
    expect(config).toContain('sha256:')
  })

  it('rejects a publisher with the wrong key', async () => {
    const intruder = publishTestPattern(ingestUrl('wrong-key'))
    await sleep(3000)
    expect(engine.getSnapshot().nodes.obs?.state).toBe('waiting')
    expect(worker(engine.getSnapshot(), 'encode:enc').state).toBe('waiting')
    await intruder.stop()
  })

  it('accepts the right key and goes live end to end', async () => {
    obs = publishTestPattern(ingestUrl(KEY))
    await waitFor('ingest online', () => engine.getSnapshot().nodes.obs?.state === 'running', 15_000)
    await waitFor('pipeline running', () => allRunning(engine, ['encode:enc', 'egress:out']))
    await waitFor('platform receiving', () => platform.receiving('stream'))
    expect((await platform.probe('stream')).video).toEqual({ codec: 'h264', width: 426, height: 240 })
    await waitFor(
      'ingest bitrate reported',
      () => (engine.getSnapshot().nodes.obs?.stats?.bitrateKbps ?? 0) > 100,
      10_000
    )
  })

  it('keeps the destination connected on a slate when the source drops', async () => {
    const before = engine.getSnapshot()
    await obs!.stop()
    await waitFor('source loss noticed', () => engine.getSnapshot().nodes.obs?.state === 'waiting', 10_000)

    // Well past the 10 s stall timeout: the workers must still be producing output (the slate), not frozen.
    const bytesAtLoss = await platform.bytes('stream')
    await sleep(13_000)

    const during = engine.getSnapshot()
    for (const id of ['encode:enc', 'egress:out']) {
      expect(worker(during, id).pid, id).toBe(worker(before, id).pid)
      expect(worker(during, id).restarts, id).toBe(0)
      expect(worker(during, id).state, id).toBe('running')
    }
    expect(await platform.receiving('stream')).toBe(true)
    expect(await platform.bytes('stream')).toBeGreaterThan(bytesAtLoss + 100_000)
    // Still the encoder's format: the slate does not change what the platform sees.
    expect((await platform.probe('stream')).video).toEqual({ codec: 'h264', width: 426, height: 240 })
  })

  it('returns to live when the source comes back, even at a different resolution', async () => {
    const before = engine.getSnapshot()
    obs = publishTestPattern(ingestUrl(KEY), '1280x720', 60)
    const tookMs = await waitFor(
      'ingest online again',
      () => engine.getSnapshot().nodes.obs?.state === 'running',
      15_000
    )
    expect(tookMs).toBeLessThan(8000)
    await sleep(5000)

    const after = engine.getSnapshot()
    for (const id of ['encode:enc', 'egress:out']) {
      expect(worker(after, id).pid, id).toBe(worker(before, id).pid)
      expect(worker(after, id).state, id).toBe('running')
    }
    // The encoder normalizes whatever arrives, so downstream never sees the source's format change.
    expect((await platform.probe('stream')).video).toEqual({ codec: 'h264', width: 426, height: 240 })
    expect(Math.abs(worker(after, 'egress:out').stats?.driftMs ?? 0)).toBeLessThan(3000)
  })
})
