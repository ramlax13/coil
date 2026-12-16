import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Engine } from '../src/index'
import {
  allRunning,
  isAlive,
  makeClip,
  newEngine,
  Platform,
  sleep,
  tempDir,
  waitFor,
  worker
} from './harness'

/**
 * One pipeline, kept running across the whole file and put through the
 * failure matrix from the design (§5.3): file → encoder → two destinations.
 * The tests run in order and build on each other, like a broadcast does.
 */
describe('a running pipeline', () => {
  const tmp = tempDir('pipeline')
  let engine: Engine
  let platform: Platform
  let clip: string

  const pipeline = (opts: { bitrate?: number; outputs: string[] }) => ({
    schemaVersion: 1,
    id: 'it-pipeline',
    nodes: [
      { id: 'file', type: 'input.file', config: { path: clip, loop: true } },
      {
        id: 'enc',
        type: 'process.encode',
        config: {
          width: 426,
          height: 240,
          fps: 30,
          videoBitrateKbps: opts.bitrate ?? 600,
          preset: 'ultrafast'
        }
      },
      ...opts.outputs.map((key) => ({
        id: key,
        type: 'output.rtmp',
        config: { url: platform.server(), streamKey: { $secret: `${key}_key` } }
      }))
    ],
    edges: [
      { id: 'e0', source: 'file', target: 'enc' },
      ...opts.outputs.map((key) => ({ id: `e-${key}`, source: 'enc', target: key }))
    ]
  })
  // The "stream key" doubles as the platform path, so each output lands somewhere we can inspect.
  const secrets = { twitch_key: 'twitch', youtube_key: 'youtube' }
  const pids = () => Object.fromEntries(engine.getSnapshot().workers.map((w) => [w.id, w.pid]))

  beforeAll(async () => {
    clip = await makeClip(tmp.dir)
    platform = await Platform.start(tmp.dir)
    engine = newEngine(tmp.dir + '/state')
  })
  afterAll(async () => {
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('starts from a document and delivers the encoded stream to the destination', async () => {
    const result = await engine.apply(pipeline({ outputs: ['twitch'] }), secrets)
    expect(result.diagnostics).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.diff?.start.map((w) => w.id)).toEqual(['source:file', 'encode:enc', 'egress:twitch'])

    await waitFor('all workers running', () =>
      allRunning(engine, ['source:file', 'encode:enc', 'egress:twitch'])
    )
    await waitFor('platform receiving', () => platform.receiving('twitch'))

    // What arrives is the encoder's fixed output format, not the 640x360 source.
    expect(await platform.probe('twitch')).toEqual({
      video: { codec: 'h264', width: 426, height: 240 },
      audio: { codec: 'aac', sampleRate: 48000 }
    })

    const snapshot = engine.getSnapshot()
    expect(snapshot.status).toBe('running')
    expect(snapshot.hub?.state).toBe('running')
    for (const id of ['file', 'enc', 'twitch']) expect(snapshot.nodes[id]?.state, id).toBe('running')
    expect(snapshot.workers.every((w) => w.restarts === 0)).toBe(true)
  })

  it('reports per-block health with live statistics', async () => {
    await waitFor('stats on every worker', () =>
      engine
        .getSnapshot()
        .workers.every((w) => (w.stats?.outTimeMs ?? 0) > 2000 && w.stats?.speed !== undefined)
    )
    const enc = worker(engine.getSnapshot(), 'encode:enc').stats!
    expect(enc.fps).toBeGreaterThan(20)
    expect(enc.speed).toBeGreaterThan(0.9)
    expect(enc.speed).toBeLessThan(1.15)
    expect(Math.abs(enc.driftMs ?? 0)).toBeLessThan(1500)
  })

  it('never writes a secret or a credential to its logs', () => {
    const lines = ['hub', 'source:file', 'encode:enc', 'egress:twitch']
      .flatMap((id) => engine.logTail(id))
      .map((l) => l.line)
    const command = lines.find((l) => l.includes('-f flv'))
    expect(command).toContain(`${platform.server()}/***`)
    expect(lines.join('\n')).not.toMatch(/pass=[0-9a-f]{8}/)
    expect(lines.join('\n')).not.toMatch(/engine:[0-9a-f]{8}/)
  })

  it('live edit: adding a destination starts only that destination', async () => {
    const before = pids()
    const next = pipeline({ outputs: ['twitch', 'youtube'] })

    // The dry run says what will happen before anything is touched.
    const dryRun = engine.plan(next, secrets)
    expect(dryRun.diff?.start.map((w) => w.id)).toEqual(['egress:youtube'])
    expect(dryRun.diff?.restart).toEqual([])
    expect(dryRun.diff?.interruptedNodeIds).toEqual([])
    expect(pids()).toEqual(before)

    const result = await engine.apply(next, secrets)
    expect(result.ok).toBe(true)
    await waitFor('youtube receiving', () => platform.receiving('youtube'))

    const after = pids()
    for (const id of ['source:file', 'encode:enc', 'egress:twitch']) expect(after[id], id).toBe(before[id])
    expect(worker(engine.getSnapshot(), 'egress:twitch').restarts).toBe(0)
  })

  it('live edit: changing the encoder restarts the encoder alone; outputs stay connected', async () => {
    const before = pids()
    const next = pipeline({ bitrate: 900, outputs: ['twitch', 'youtube'] })
    const dryRun = engine.plan(next, secrets)
    expect(dryRun.diff?.restart.map((w) => w.id)).toEqual(['encode:enc'])
    expect(dryRun.diff?.interruptedNodeIds).toEqual(['enc', 'twitch', 'youtube'])

    await engine.apply(next, secrets)
    await waitFor(
      'encoder running again',
      () => allRunning(engine, ['encode:enc']) && pids()['encode:enc'] !== before['encode:enc']
    )

    const snapshot = engine.getSnapshot()
    for (const id of ['source:file', 'egress:twitch', 'egress:youtube']) {
      expect(worker(snapshot, id).pid, id).toBe(before[id])
      expect(worker(snapshot, id).restarts, id).toBe(0)
    }
    expect(await platform.receiving('twitch')).toBe(true)
    expect(await platform.receiving('youtube')).toBe(true)
  })

  it('an encoder crash is contained: it restarts alone and the destinations never disconnect', async () => {
    const before = pids()
    process.kill(before['encode:enc']!, 'SIGKILL')

    // While the encoder is down the hub feeds the outputs its slate, so the platform keeps receiving.
    await waitFor(
      'crash noticed',
      () => worker(engine.getSnapshot(), 'encode:enc').state !== 'running',
      5000,
      20
    )
    const bytesDuringOutage = await platform.bytes('twitch')

    const tookMs = await waitFor('encoder back', () => allRunning(engine, ['encode:enc']), 15_000, 50)
    expect(tookMs).toBeLessThan(6000)

    const snapshot = engine.getSnapshot()
    expect(worker(snapshot, 'encode:enc')).toMatchObject({ restarts: 1, lastExit: { reason: 'exited' } })
    for (const id of ['source:file', 'egress:twitch', 'egress:youtube']) {
      expect(worker(snapshot, id).pid, id).toBe(before[id])
      expect(worker(snapshot, id).restarts, id).toBe(0)
    }
    expect(await platform.receiving('twitch')).toBe(true)
    expect(await platform.bytes('twitch')).toBeGreaterThan(bytesDuringOutage)
  })

  it('an output crash is contained: it restarts alone', async () => {
    const before = pids()
    process.kill(before['egress:youtube']!, 'SIGKILL')
    await waitFor(
      'output crash noticed',
      () => pids()['egress:youtube'] !== before['egress:youtube'],
      5000,
      20
    )
    const tookMs = await waitFor('output back', () => allRunning(engine, ['egress:youtube']), 15_000, 50)
    // About 4.9 s on the machine this was written on: the retry delay, then ffmpeg's look at the
    // stream. The limit is there to catch that doubling, not to ride four milliseconds above it.
    expect(tookMs).toBeLessThan(7000)

    const snapshot = engine.getSnapshot()
    for (const id of ['source:file', 'encode:enc', 'egress:twitch'])
      expect(worker(snapshot, id).pid, id).toBe(before[id])
    await waitFor('youtube receiving again', () => platform.receiving('youtube'), 10_000)
  })

  it('a hub crash is survived: the hub restarts and every worker reconverges', async () => {
    const hubPid = engine.getSnapshot().hub!.pid!
    process.kill(hubPid, 'SIGKILL')
    await waitFor('hub crash noticed', () => engine.getSnapshot().hub?.pid !== hubPid, 5000, 20)

    const ids = ['source:file', 'encode:enc', 'egress:twitch', 'egress:youtube']
    const tookMs = await waitFor(
      'everything running again',
      () => engine.getSnapshot().hub?.state === 'running' && allRunning(engine, ids),
      40_000
    )
    expect(tookMs).toBeLessThan(25_000)
    await waitFor(
      'platform receiving again',
      async () => (await platform.receiving('twitch')) && (await platform.receiving('youtube')),
      15_000
    )
    expect(engine.getSnapshot().hub?.restarts).toBe(1)
  })

  it('live edit: removing a destination stops only that destination', async () => {
    const before = pids()
    const result = await engine.apply(pipeline({ bitrate: 900, outputs: ['twitch'] }), secrets)
    expect(result.diff?.stop.map((w) => w.id)).toEqual(['egress:youtube'])
    expect(isAlive(before['egress:youtube'])).toBe(false)
    const after = pids()
    expect(Object.keys(after)).toEqual(['source:file', 'encode:enc', 'egress:twitch'])
    for (const id of Object.keys(after)) expect(after[id], id).toBe(before[id])
    await waitFor('youtube no longer receiving', async () => !(await platform.receiving('youtube')), 10_000)
    expect(await platform.receiving('twitch')).toBe(true)
  })

  it('refuses an invalid edit and leaves the running pipeline alone', async () => {
    const before = pids()
    const broken = pipeline({ bitrate: 900, outputs: ['twitch'] })
    broken.edges.push({ id: 'loop', source: 'enc', target: 'enc' })
    const result = await engine.apply(broken, secrets)
    expect(result.ok).toBe(false)
    expect(result.diagnostics.map((d) => d.code)).toContain('graph.cycle')
    await sleep(500)
    expect(pids()).toEqual(before)
    expect(engine.getSnapshot().status).toBe('running')
  })

  it('stop ends every process, including the hub', async () => {
    const snapshot = engine.getSnapshot()
    const everyPid = [snapshot.hub!.pid!, ...snapshot.workers.map((w) => w.pid!)]
    expect(everyPid.every(isAlive)).toBe(true)

    const started = Date.now()
    await engine.stop()
    expect(Date.now() - started).toBeLessThan(6500)

    await waitFor('all processes gone', () => everyPid.every((pid) => !isAlive(pid)), 3000, 50)
    expect(engine.getSnapshot()).toMatchObject({ status: 'idle', workers: [] })
    await waitFor('platform stops receiving', async () => !(await platform.receiving('twitch')), 10_000)
  })
})
