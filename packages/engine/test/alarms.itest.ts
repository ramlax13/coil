import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Engine } from '../src/index'
import { binaries, explainOnFailure, newEngine, tempDir, waitFor } from './harness'

const FFMPEG = binaries.ffmpeg!

/**
 * A 15-second clip with one of each fault, at known times:
 *   picture: moving 0–4 s, black 4–8 s, one still frame 8–12 s, moving 12–15 s
 *   sound:   tone 0–6 s, silence 6–11 s, tone 11–15 s
 */
function makeFaultyClip(dir: string): string {
  const file = join(dir, 'faults.mp4')
  const lavfi = (source: string) => ['-f', 'lavfi', '-i', source]
  execFileSync(FFMPEG, [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...lavfi('testsrc2=s=320x180:r=30:d=4'),
    ...lavfi('color=c=black:s=320x180:r=30:d=4'),
    ...lavfi('testsrc2=s=320x180:r=30:d=1,loop=loop=120:size=1:start=0'),
    ...lavfi('testsrc2=s=320x180:r=30:d=3'),
    ...lavfi('sine=frequency=440:sample_rate=48000:d=6'),
    ...lavfi('anullsrc=r=48000:cl=mono:d=5'),
    ...lavfi('sine=frequency=440:sample_rate=48000:d=4'),
    '-filter_complex',
    '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0,trim=duration=15[v];[4:a][5:a][6:a]concat=n=3:v=0:a=1[a]',
    ...['-map', '[v]', '-map', '[a]', '-t', '15'],
    ...[
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '30',
      '-c:a',
      'aac',
      '-ac',
      '2'
    ],
    file
  ])
  return file
}

/**
 * A Stream alarm watching a real stream through the hub: each fault is
 * announced when it begins and when it is over, and the block shows what it
 * currently sees.
 */
describe('stream alarms, end to end', () => {
  const tmp = tempDir('alarms')
  let engine: Engine
  const alerts: string[] = []

  beforeAll(() => {
    engine = newEngine(join(tmp.dir, 'state'))
    engine.on((event) => {
      if (event.type === 'alert' && event.message.startsWith('Stream alarm')) alerts.push(event.message)
    })
  })
  afterAll(async () => {
    await engine.shutdown()
    tmp.cleanup()
  })

  it('raises and clears an alarm for a black picture, a frozen picture and silence', async () => {
    const clip = makeFaultyClip(tmp.dir)
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-alarms',
        nodes: [
          { id: 'file', type: 'input.file', config: { path: clip, loop: false } },
          {
            id: 'watch',
            type: 'output.alarm',
            config: { blackAfterSec: 1, frozenAfterSec: 1, silentAfterSec: 1 }
          }
        ],
        edges: [{ id: 'a', source: 'file', target: 'watch' }]
      },
      {}
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)

    // While the picture is black the block says so, and says only that: black is also "not moving".
    await explainOnFailure(
      engine,
      waitFor(
        'the black picture to be seen',
        () => engine.getSnapshot().nodes.watch?.alarms?.includes('black') === true,
        40_000
      )
    )
    const duringBlack = engine.getSnapshot().nodes.watch!
    expect(duringBlack.state).toBe('degraded')
    expect(duringBlack.alarms).not.toContain('frozen')
    expect(duringBlack.detail).toMatch(/^Black picture/)

    // Then the still frame, and in the meantime the sound has gone and come back.
    await waitFor(
      'the frozen picture to be seen',
      () => engine.getSnapshot().nodes.watch?.alarms?.includes('frozen') === true,
      30_000
    )
    await waitFor(
      'every fault to be over',
      () =>
        ['black picture', 'frozen picture', 'no sound'].every((f) =>
          alerts.includes(`Stream alarm watch: ${f} is over`)
        ),
      30_000
    )

    expect(alerts).toEqual([
      'Stream alarm watch: black picture',
      'Stream alarm watch: no sound',
      'Stream alarm watch: black picture is over',
      'Stream alarm watch: frozen picture',
      'Stream alarm watch: no sound is over',
      'Stream alarm watch: frozen picture is over'
    ])
    // With nothing wrong, nothing is shown.
    await waitFor('the block to be clear', () => engine.getSnapshot().nodes.watch?.alarms === undefined)
  })
})
