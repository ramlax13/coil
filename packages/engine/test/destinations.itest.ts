import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Engine } from '../src/index'
import { allRunning, makeClip, newEngine, Platform, sleep, tempDir, waitFor, worker } from './harness'

/**
 * Design §5.3, first row: one destination dropping must not affect another.
 * In the MVP both shared one ffmpeg process through the tee muxer, so a
 * hiccup at one platform ended the stream to all of them.
 */
describe('destination failure isolation', () => {
  const tmp = tempDir('destinations')
  let engine: Engine
  let twitch: Platform
  let youtube: Platform

  beforeAll(async () => {
    const clip = await makeClip(tmp.dir)
    twitch = await Platform.start(tmp.dir, 'twitch')
    youtube = await Platform.start(tmp.dir, 'youtube')
    engine = newEngine(tmp.dir + '/state')
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-destinations',
        nodes: [
          { id: 'file', type: 'input.file', config: { path: clip } },
          {
            id: 'enc',
            type: 'process.encode',
            config: { width: 426, height: 240, videoBitrateKbps: 600, preset: 'ultrafast' }
          },
          {
            id: 'twitch',
            type: 'output.rtmp',
            config: { url: twitch.server(), streamKey: { $secret: 'key' } }
          },
          {
            id: 'youtube',
            type: 'output.rtmp',
            config: { url: youtube.server(), streamKey: { $secret: 'key' } }
          }
        ],
        edges: [
          { id: 'e1', source: 'file', target: 'enc' },
          { id: 'e2', source: 'enc', target: 'twitch' },
          { id: 'e3', source: 'enc', target: 'youtube' }
        ]
      },
      { key: 'stream' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await waitFor('pipeline running', () =>
      allRunning(engine, ['encode:enc', 'egress:twitch', 'egress:youtube'])
    )
    await waitFor(
      'both platforms receiving',
      async () => (await twitch.receiving('stream')) && (await youtube.receiving('stream'))
    )
  })
  afterAll(async () => {
    await engine.shutdown()
    await twitch.down()
    await youtube.down()
    tmp.cleanup()
  })

  it('when one destination goes down, the other keeps streaming untouched', async () => {
    const before = engine.getSnapshot()
    const twitchBytes = await twitch.bytes('stream')

    await youtube.down()
    await waitFor(
      'youtube output to notice',
      () => worker(engine.getSnapshot(), 'egress:youtube').state !== 'running',
      15_000,
      50
    )

    // Leave it down through several failed retries. (How long one attempt takes to fail depends on how
    // quickly the OS refuses the connection, so wait on the retry count rather than the clock.)
    await waitFor(
      'repeated retries',
      () => worker(engine.getSnapshot(), 'egress:youtube').restarts >= 2,
      30_000
    )
    await sleep(1000)
    const during = engine.getSnapshot()
    const failing = worker(during, 'egress:youtube')
    expect(failing.state).not.toBe('failed') // a destination is retried forever
    expect(during.nodes.youtube?.detail).toBeTruthy()

    for (const id of ['source:file', 'encode:enc', 'egress:twitch']) {
      expect(worker(during, id).pid, id).toBe(worker(before, id).pid)
      expect(worker(during, id).restarts, id).toBe(0)
      expect(worker(during, id).state, id).toBe('running')
    }
    expect(await twitch.receiving('stream')).toBe(true)
    expect(await twitch.bytes('stream')).toBeGreaterThan(twitchBytes)
  })

  it('when the destination comes back, its output reconnects on its own', async () => {
    await youtube.up()
    // Backoff has grown to a few seconds by now, so allow for one more interval.
    const tookMs = await waitFor('youtube receiving again', () => youtube.receiving('stream'), 30_000)
    expect(tookMs).toBeLessThan(20_000)
    await waitFor('youtube output running', () => allRunning(engine, ['egress:youtube']), 10_000)
    expect(worker(engine.getSnapshot(), 'egress:twitch').restarts).toBe(0)
  })
})

/**
 * An output with a backup server: when the main one cannot be reached it
 * sends to the backup, and when the backup later drops it tries main first.
 */
describe('a backup destination', () => {
  const tmp = tempDir('backup-destination')
  let engine: Engine
  let primary: Platform
  let backup: Platform

  beforeAll(async () => {
    primary = await Platform.start(tmp.dir, 'primary')
    backup = await Platform.start(tmp.dir, 'backup')
    engine = newEngine(tmp.dir + '/state')
  })
  afterAll(async () => {
    await engine.shutdown()
    await primary.down()
    await backup.down()
    tmp.cleanup()
  })

  it('is used when the main server goes away, and main is tried first again afterwards', async () => {
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-backup-destination',
        nodes: [
          { id: 'bars', type: 'input.testPattern', config: { width: 640, height: 360 } },
          {
            id: 'enc',
            type: 'process.encode',
            config: { width: 426, height: 240, videoBitrateKbps: 600, preset: 'ultrafast' }
          },
          {
            id: 'out',
            type: 'output.rtmp',
            config: { url: primary.server(), backupUrl: backup.server(), streamKey: { $secret: 'key' } }
          }
        ],
        edges: [
          { id: 'a', source: 'bars', target: 'enc' },
          { id: 'b', source: 'enc', target: 'out' }
        ]
      },
      { key: 'stream' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await waitFor('the main server receiving', () => primary.receiving('stream'), 60_000)
    expect(await backup.receiving('stream')).toBe(false)
    const encoderPid = worker(engine.getSnapshot(), 'encode:enc').pid

    // The main server goes down. Two failed tries later the same output is sending to the backup.
    await primary.down()
    await waitFor('the backup server receiving', () => backup.receiving('stream'), 90_000)
    await waitFor(
      'the block to say so',
      () => engine.getSnapshot().nodes.out?.detail === 'Sending to the backup server'
    )
    // Nothing upstream was touched to do it.
    expect(worker(engine.getSnapshot(), 'encode:enc').pid).toBe(encoderPid)

    // Main returns and the backup drops: main is the first one tried.
    await primary.up()
    await backup.down()
    await waitFor('the main server receiving again', () => primary.receiving('stream'), 90_000)
    await waitFor('the note to clear', () => engine.getSnapshot().nodes.out?.detail === undefined)
  })
})
