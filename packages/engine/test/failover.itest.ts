import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ingestAddress } from '../src/hub/config'
import { freeTcpPort } from '../src/hub/ports'
import type { Engine } from '../src/index'
import {
  allRunning,
  binaries,
  explainOnFailure,
  newEngine,
  Platform,
  publishTestPattern,
  tempDir,
  waitFor,
  worker
} from './harness'

type Publisher = ReturnType<typeof publishTestPattern>
type Rgb = [number, number, number]

const isRed = ([r, g, b]: Rgb) => r > 170 && g < 80 && b < 80
const isBlue = ([r, g, b]: Rgb) => b > 170 && r < 80 && g < 80

/**
 * A Backup switch between two live sources, with real encoders sending them:
 * the main one sends red, the backup blue, so what reaches the platform says
 * which source is on air.
 */
describe('backup source, end to end', () => {
  const tmp = tempDir('failover')
  let platform: Platform
  let engine: Engine
  let main: Publisher | undefined
  let backup: Publisher | undefined
  let urlOf: (nodeId: string) => string

  const doc = (mode: 'auto' | 'main' | 'backup', port: number, verifyBackup = false) => ({
    schemaVersion: 1,
    id: 'it-failover',
    nodes: [
      {
        id: 'cam',
        type: 'input.rtmpListen',
        config: { port, exposure: 'local', streamKey: { $secret: 'cam' } }
      },
      {
        id: 'spare',
        type: 'input.rtmpListen',
        config: { port, exposure: 'local', streamKey: { $secret: 'spare' } }
      },
      {
        id: 'sw',
        type: 'switch.failover',
        config: { mode, switchAfterSec: 2, returnAfterSec: 3, verifyBackup, faultAfterSec: 2 }
      },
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
      { id: 'out', type: 'output.rtmp', config: { url: platform.server(), streamKey: { $secret: 'dest' } } }
    ],
    edges: [
      { id: 'a', source: 'cam', target: 'sw', targetHandle: 'main' },
      { id: 'b', source: 'spare', target: 'sw', targetHandle: 'backup' },
      { id: 'c', source: 'sw', target: 'enc' },
      { id: 'd', source: 'enc', target: 'out' }
    ]
  })
  const secrets = { cam: 'cam-key', spare: 'spare-key', dest: 'onair' }
  let port: number

  const onAir = () => platform.colorAt('onair', 200, 110, 16)
  const sw = () => engine.getSnapshot().nodes.sw
  const outputPid = () => worker(engine.getSnapshot(), 'egress:out').pid

  beforeAll(async () => {
    platform = await Platform.start(tmp.dir)
    engine = newEngine(join(tmp.dir, 'state'))
    port = await freeTcpPort()
  })
  afterAll(async () => {
    await main?.stop()
    await backup?.stop()
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('puts the main source on air while both are there', async () => {
    const result = await engine.apply(doc('auto', port), secrets)
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    urlOf = (nodeId) => {
      const info = engine.getSnapshot().ingests.find((i) => i.nodeId === nodeId)!
      const address = ingestAddress(info, '127.0.0.1', secrets[nodeId as 'cam' | 'spare'])
      return `${address.server}/${address.streamKey}`
    }
    await waitFor('the hub', () => engine.getSnapshot().hub?.state === 'running')
    main = publishTestPattern(urlOf('cam'), '640x360', 30, 'color=c=red')
    backup = publishTestPattern(urlOf('spare'), '640x360', 30, 'color=c=blue')
    await explainOnFailure(
      engine,
      waitFor('the stream at the platform', () => platform.receiving('onair'), 60_000)
    )
    await explainOnFailure(
      engine,
      waitFor('red on air', async () => isRed(await onAir()), 30_000)
    )
    await waitFor('the switch to see both sources', () => sw()?.detail === 'On main · backup ready')
    expect(sw()?.state).toBe('running')
  })

  it('switches to the backup when the main source is lost, without disconnecting the output', async () => {
    const pid = outputPid()
    const encoderBefore = worker(engine.getSnapshot(), 'encode:enc').pid
    await main!.stop()
    await explainOnFailure(
      engine,
      waitFor('blue on air', async () => isBlue(await onAir()), 40_000)
    )
    expect(sw()).toMatchObject({ state: 'degraded', detail: 'On backup · main is away' })
    // Only the encoder was restarted, to read the other source. The output and its connection to the
    // platform are the ones it had.
    expect(worker(engine.getSnapshot(), 'encode:enc').pid).not.toBe(encoderBefore)
    expect(outputPid()).toBe(pid)
    expect(await platform.receiving('onair')).toBe(true)
  })

  it('returns to main once it has been back for the set time', async () => {
    const pid = outputPid()
    main = publishTestPattern(urlOf('cam'), '640x360', 30, 'color=c=red')
    await explainOnFailure(
      engine,
      waitFor('red on air again', async () => isRed(await onAir()), 40_000)
    )
    await waitFor('the switch to settle', () => sw()?.detail === 'On main · backup ready')
    expect(outputPid()).toBe(pid)
  })

  it('can be held on a source by hand while running: the edit itself restarts nothing', async () => {
    const pid = outputPid()
    const held = await engine.apply(doc('backup', port), secrets)
    expect(held.ok, JSON.stringify(held.diagnostics)).toBe(true)
    // To the reconciler nothing changed: the switch is not a process. The engine acts on the new rule.
    expect(held.diff).toMatchObject({ start: [], stop: [], restart: [], switches: ['sw'] })
    await explainOnFailure(
      engine,
      waitFor('blue on air by hand', async () => isBlue(await onAir()), 40_000)
    )
    expect(sw()?.detail).toBe('Held on the backup source')
    expect(outputPid()).toBe(pid)

    const released = await engine.apply(doc('main', port), secrets)
    expect(released.ok).toBe(true)
    await explainOnFailure(
      engine,
      waitFor('red on air by hand', async () => isRed(await onAir()), 40_000)
    )
    // The picture can be back a moment before the encoder has proven that its output time moves.
    await explainOnFailure(
      engine,
      waitFor(
        'the encoder and the output running',
        () => allRunning(engine, ['encode:enc', 'egress:out']),
        10_000
      )
    )
  })

  it('rejects connected frozen and black backups until a moving standby with sound qualifies', async () => {
    const pid = outputPid()
    const result = await engine.apply(doc('auto', port, true), secrets)
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    const backupIssue = (quality: string) => () =>
      sw()?.detail?.includes('Backup has a fault (' + quality) === true
    // The previous sender is blue but static. The guard must never qualify it during warmup.
    const ready: boolean[] = []
    const unsubscribe = engine.on((event) => {
      if (event.type === 'snapshot' && event.snapshot.nodes.sw?.selection) {
        ready.push(event.snapshot.nodes.sw.selection.backupReady)
      }
    })
    try {
      await explainOnFailure(engine, waitFor('frozen standby rejected', backupIssue('frozen picture'), 20000))
      await backup!.stop()
      await waitFor('spare disconnected', () => engine.getSnapshot().nodes.spare?.state !== 'running')
      backup = publishTestPattern(urlOf('spare'), '640x360', 30, 'color=c=black')
      await explainOnFailure(engine, waitFor('black standby rejected', backupIssue('black picture'), 20000))
      expect(engine.getSnapshot().nodes.spare?.state).toBe('running')
      await main!.stop()
      await waitFor('main gone', () => !sw()?.selection?.mainReady)
      const now = performance.now()
      await waitFor('the normal take time to elapse', () => performance.now() - now > 3000)
      expect(sw()?.selection).toMatchObject({ active: 'main', backupReady: false })
      expect(ready).not.toContain(true)
      expect(engine.getSnapshot().outputs?.[0]?.state).toBe('fallback')
      expect(outputPid()).toBe(pid)
    } finally {
      unsubscribe()
    }
    await backup.stop()
    await waitFor('black source disconnected', () => engine.getSnapshot().nodes.spare?.state !== 'running')
    backup = publishTestPattern(urlOf('spare'))
    const qualified = await explainOnFailure(
      engine,
      waitFor('standby passes the guard', () => sw()?.selection?.active === 'backup', 30000)
    )
    expect(qualified).toBeGreaterThanOrEqual(2000)
    expect(sw()?.selection?.backupReady).toBe(true)
    await waitFor('encoder on standby', () => allRunning(engine, ['encode:enc', 'egress:out']))
    expect(outputPid()).toBe(pid)
    expect(await platform.receiving('onair')).toBe(true)
  }, 90000)
})

/**
 * A sender that stays connected while its picture fails: a red field with a moving inset for
 * `liveSeconds`, then black for good. The sound carries on throughout.
 */
function publishRedThenBlack(url: string, liveSeconds: number): ChildProcess {
  const live =
    `color=c=red:s=640x360:r=30:d=${liveSeconds}[bg];testsrc2=s=320x180:r=30:d=${liveSeconds}[fg];` +
    '[bg][fg]overlay=x=320:y=180,format=yuv420p,setsar=1[live]'
  const dead = 'color=c=black:s=640x360:r=30,format=yuv420p,setsar=1[dead]'
  return spawn(
    binaries.ffmpeg!,
    [
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-re', '-f', 'lavfi', '-i', `${live};${dead};[live][dead]concat=n=2:v=1:a=0[out0]`],
      ...['-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
      // A 600 ms edit to black before the sustained failure must not cause a take.
      '-vf',
      "drawbox=color=black:t=fill:enable='between(t,12,12.6)'",
      ...[
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-g',
        '30',
        '-pix_fmt',
        'yuv420p'
      ],
      ...['-b:v', '1000k', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-f', 'flv', url]
    ],
    { stdio: 'ignore', windowsHide: true }
  )
}

/**
 * The failure a lost connection does not cover: the main encoder is still there and still
 * sending, but what it sends is black.
 */
describe('backup source on a bad picture, end to end', () => {
  const tmp = tempDir('failover-fault')
  let platform: Platform
  let engine: Engine
  let main: ChildProcess | undefined
  let backup: Publisher | undefined
  const secrets = { cam: 'cam-key', spare: 'spare-key', dest: 'onair' }
  // Clear of the moving inset, which fills the lower right quarter of the picture.
  const onAir = () => platform.colorAt('onair', 90, 50, 16)

  beforeAll(async () => {
    platform = await Platform.start(tmp.dir)
    engine = newEngine(join(tmp.dir, 'state'))
  })
  afterAll(async () => {
    main?.kill('SIGKILL')
    await backup?.stop()
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('leaves a main source that is connected but black, and says why', async () => {
    const port = await freeTcpPort()
    const ingest = (id: string) => ({
      id,
      type: 'input.rtmpListen',
      config: { port, exposure: 'local', streamKey: { $secret: id } }
    })
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-failover-fault',
        nodes: [
          ingest('cam'),
          ingest('spare'),
          {
            id: 'sw',
            type: 'switch.failover',
            config: { switchAfterSec: 3, returnAfterSec: 3, switchOnFaults: true, faultAfterSec: 2 }
          },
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
          {
            id: 'out',
            type: 'output.rtmp',
            config: { url: platform.server(), streamKey: { $secret: 'dest' } }
          }
        ],
        edges: [
          { id: 'a', source: 'cam', target: 'sw', targetHandle: 'main' },
          { id: 'b', source: 'spare', target: 'sw', targetHandle: 'backup' },
          { id: 'c', source: 'sw', target: 'enc' },
          { id: 'd', source: 'enc', target: 'out' }
        ]
      },
      secrets
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    const urlOf = (nodeId: 'cam' | 'spare') => {
      const info = engine.getSnapshot().ingests.find((i) => i.nodeId === nodeId)!
      const address = ingestAddress(info, '127.0.0.1', secrets[nodeId])
      return `${address.server}/${address.streamKey}`
    }
    await waitFor('the hub', () => engine.getSnapshot().hub?.state === 'running')
    // Long enough on a good picture for the stream to be on air and seen to be fine, then black.
    main = publishRedThenBlack(urlOf('cam'), 25)
    backup = publishTestPattern(urlOf('spare'), '640x360', 30, 'color=c=blue')

    await explainOnFailure(
      engine,
      waitFor('red on air', async () => isRed(await onAir()), 40_000)
    )
    // A moving picture with sound is no fault, so the switch sits on main.
    await waitFor(
      'the switch to see both sources',
      () => engine.getSnapshot().nodes.sw?.detail === 'On main · backup ready'
    )
    const outputPid = worker(engine.getSnapshot(), 'egress:out').pid

    await waitFor(
      'brief dip observed by the decoder',
      () => engine.logTail('watch:sw').some((l) => l.line.includes('lavfi.black_end=')),
      30000
    )
    expect(engine.getSnapshot().nodes.sw?.selection?.active).toBe('main')
    expect(engine.getSnapshot().incidents?.filter((e) => e.kind === 'switch')).toHaveLength(0)
    // The main picture goes black. Its sender is still connected, and stays so.
    await explainOnFailure(
      engine,
      waitFor('blue on air', async () => isBlue(await onAir()), 60_000)
    )
    const snapshot = engine.getSnapshot()
    expect(snapshot.nodes.cam?.state).toBe('running')
    expect(snapshot.nodes.sw).toMatchObject({
      state: 'degraded',
      detail: 'On backup · main has a fault (black picture)'
    })
    expect(worker(snapshot, 'egress:out').pid).toBe(outputPid)

    // A good picture again from main: back after the return time.
    main.kill('SIGKILL')
    main = publishRedThenBlack(urlOf('cam'), 600)
    await explainOnFailure(
      engine,
      waitFor('red on air again', async () => isRed(await onAir()), 60_000)
    )
    expect(worker(engine.getSnapshot(), 'egress:out').pid).toBe(outputPid)
  })
})
