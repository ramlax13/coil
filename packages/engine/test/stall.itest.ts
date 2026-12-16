import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Engine } from '../src/index'
import {
  allRunning,
  freezableProxy,
  makeClip,
  newEngine,
  Platform,
  tempDir,
  waitFor,
  worker
} from './harness'

/**
 * Design §5.3, "worker stalls". A destination that stops reading without
 * closing the connection gives the sender no error at all: in the M0 spike
 * ffmpeg kept running and kept reporting progress for as long as we watched,
 * with its output time frozen. Only the supervisor's watchdog catches this.
 */
describe('a destination that silently stops accepting data', () => {
  const tmp = tempDir('stall')
  let engine: Engine
  let platform: Platform
  let proxy: Awaited<ReturnType<typeof freezableProxy>>

  beforeAll(async () => {
    const clip = await makeClip(tmp.dir)
    platform = await Platform.start(tmp.dir)
    proxy = await freezableProxy(platform.rtmpPort)
    engine = newEngine(tmp.dir + '/state')
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-stall',
        nodes: [
          { id: 'file', type: 'input.file', config: { path: clip } },
          {
            id: 'healthy',
            type: 'output.rtmp',
            config: { url: platform.server(), streamKey: { $secret: 'a' } }
          },
          {
            id: 'stuck',
            type: 'output.rtmp',
            config: { url: `rtmp://127.0.0.1:${proxy.port}/live`, streamKey: { $secret: 'b' } }
          }
        ],
        edges: [
          { id: 'e1', source: 'file', target: 'healthy' },
          { id: 'e2', source: 'file', target: 'stuck' }
        ]
      },
      { a: 'healthy', b: 'stuck' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await waitFor('both outputs running', () => allRunning(engine, ['egress:healthy', 'egress:stuck']))
    await waitFor(
      'both streams arriving',
      async () => (await platform.receiving('healthy')) && (await platform.receiving('stuck'))
    )
  })
  afterAll(async () => {
    await engine.shutdown()
    proxy.close()
    await platform.down()
    tmp.cleanup()
  })

  it('is detected from frozen output time and the output is killed and retried', async () => {
    const before = engine.getSnapshot()
    proxy.freeze()

    const detectedMs = await waitFor(
      'the stalled output to be killed',
      () => worker(engine.getSnapshot(), 'egress:stuck').pid !== worker(before, 'egress:stuck').pid,
      30_000,
      100
    )
    // The watchdog allows 10 s without progress; socket buffers take a moment to fill before output freezes.
    expect(detectedMs).toBeGreaterThan(8000)
    expect(detectedMs).toBeLessThan(20_000)
    expect(worker(engine.getSnapshot(), 'egress:stuck').lastExit?.reason).toBe('stalled')

    const after = engine.getSnapshot()
    for (const id of ['source:file', 'egress:healthy']) {
      expect(worker(after, id).pid, id).toBe(worker(before, id).pid)
      expect(worker(after, id).restarts, id).toBe(0)
    }
    expect(await platform.receiving('healthy')).toBe(true)
  })
})
