import { describe, expect, it } from 'vitest'
import { compile } from '../compiler/compile'
import { doc } from '../compiler/testing'
import { displayArgv } from '../plan/resolve'
import { activeAlarms, BlackHold, describeAlarms, parseAlarmLine } from './alarms'
import type { AlarmKind } from './alarms'

describe('reading a Stream alarm’s log', () => {
  it('knows the lines that say a fault has begun or ended', () => {
    // Exactly as ffmpeg 8.0 prints them.
    expect(parseAlarmLine('[Parsed_metadata_3 @ 00000203590fcac0] lavfi.black_start=4')).toEqual({
      kind: 'black',
      active: true
    })
    expect(parseAlarmLine('[Parsed_metadata_4 @ 000002035923c440] lavfi.black_end=8')).toEqual({
      kind: 'black',
      active: false
    })
    expect(parseAlarmLine('[freezedetect @ 00000203593432c0] lavfi.freezedetect.freeze_start: 4')).toEqual({
      kind: 'frozen',
      active: true
    })
    expect(parseAlarmLine('[freezedetect @ 00000203593432c0] lavfi.freezedetect.freeze_end: 8')).toEqual({
      kind: 'frozen',
      active: false
    })
    expect(parseAlarmLine('[silencedetect @ 000002035869ef40] silence_start: 6')).toEqual({
      kind: 'silent',
      active: true
    })
    expect(
      parseAlarmLine('[silencedetect @ 000002035869ef40] silence_end: 11.000021 | silence_duration: 5.000021')
    ).toEqual({ kind: 'silent', active: false })
  })

  it('takes a rebuilt filter chain as the end of what its detectors had found', () => {
    // The stream changed format under the watcher. The new detectors start from nothing and never
    // report the old fault over, so the engine has to.
    expect(
      parseAlarmLine(
        '[vf#0:0 @ 0000021a96542880] Reconfiguring filter graph because video parameters changed to yuv420p(unknown, unknown), 640x360'
      )
    ).toEqual({ reset: ['black', 'frozen'] })
    expect(
      parseAlarmLine(
        '[af#0:1 @ 0000021a96542990] Reconfiguring filter graph because audio parameters changed to 44100 Hz, stereo, fltp'
      )
    ).toEqual({ reset: ['silent'] })
  })

  it('takes nothing from the lines around them', () => {
    for (const line of [
      // The after-the-fact summary and the duration lines carry no new state.
      '[blackdetect @ 00000203593035c0] black_start:4 black_end:8 black_duration:4',
      '[freezedetect @ 00000203593432c0] lavfi.freezedetect.freeze_duration: 4',
      "Input #0, rtsp, from 'rtsp://127.0.0.1:8554/stage/enc':",
      'Stream #0:0: Video: h264 (High), yuv420p(progressive), 1280x720, 30 fps',
      ''
    ]) {
      expect(parseAlarmLine(line), line).toBeNull()
    }
  })

  it('shows a black picture as black, not as black and frozen', () => {
    const of = (...kinds: AlarmKind[]) => new Set(kinds)
    expect(activeAlarms(of('frozen', 'black'))).toEqual(['black'])
    expect(describeAlarms(of('frozen', 'black', 'silent'))).toBe('Black picture · No sound')
    expect(describeAlarms(of('frozen'))).toBe('Frozen picture')
    expect(describeAlarms(of())).toBe('')
  })
})

describe('honouring the configured black duration', () => {
  const start = { kind: 'black', active: true } as const
  const end = { kind: 'black', active: false } as const
  const freeze = { kind: 'frozen', active: true } as const
  const hold = () => new BlackHold({ blackAfterSec: 3, frozenAfterSec: 3 })
  it('waits for continuous black and decoder progress, including when a freeze fires first', () => {
    const filter = hold()
    expect(filter.read(start, 50)).toBeNull()
    expect(filter.read(freeze, 3030)).toBeNull()
    expect(filter.advance(3049)).toBeNull()
    expect(filter.advance(3050)).toEqual(start)
    expect(filter.advance(3500)).toBeNull()
    expect(filter.read(end, 3700)).toEqual(end)
  })
  it('cancels a short dip on return, rebuild, or exit, leaving audio events alone', () => {
    const filter = hold()
    filter.read(start, 0)
    filter.read(end, 600)
    expect(filter.advance(4000)).toBeNull()
    filter.read(start, 5000)
    filter.read({ reset: ['black', 'frozen'] }, 6000)
    expect(filter.advance(8500)).toBeNull()
    filter.read(start, 9000)
    filter.reset()
    expect(filter.advance(13000)).toBeNull()
    filter.read(start, 14000)
    filter.read({ reset: ['silent'] }, 15000)
    expect(filter.advance(17000)).toEqual(start)
  })
  it('keeps an earlier independent freeze threshold', () => {
    const filter = new BlackHold({ blackAfterSec: 10, frozenAfterSec: 2 })
    filter.read(start, 0)
    expect(filter.read(freeze, 2000)).toEqual(freeze)
  })
})

describe('the Stream alarm block', () => {
  const pipeline = (alarm: Record<string, unknown> = {}, edges = ['obs>enc', 'enc>out', 'enc>alarm']) =>
    compile(
      doc(
        [
          { id: 'obs', type: 'input.rtmpListen', config: { streamKey: { $secret: 'k' } } },
          { id: 'enc', type: 'process.encode' },
          { id: 'out', type: 'output.rtmp', config: { url: 'rtmp://live.example.com/app' } },
          { id: 'alarm', type: 'output.alarm', config: alarm }
        ],
        edges
      )
    )
  const watcher = (plan: ReturnType<typeof compile>) => plan.workers.find((w) => w.id === 'egress:alarm')!
  const after = (argv: string[], flag: string) => argv[argv.lastIndexOf(flag) + 1]

  it('decodes its stream small and slow, runs the three detectors, and keeps nothing', () => {
    const worker = watcher(pipeline())
    expect(worker.watch).toBe(true)
    const argv = displayArgv(worker.argv)
    // Decoded, so RTSP; and the detectors speak at "info".
    expect(argv.join(' ')).toContain('-rtsp_transport tcp -i rtsp://<hub>/stage/enc')
    expect(after(argv, '-loglevel')).toBe('info')
    expect(after(argv, '-vf')).toBe(
      'fps=5,scale=320:-2,blackdetect=d=3:pix_th=0.10,metadata=mode=print:key=lavfi.black_start,metadata=mode=print:key=lavfi.black_end,freezedetect=n=0.003:d=5'
    )
    expect(after(argv, '-af')).toBe('silencedetect=n=-50dB:d=5')
    expect(argv.slice(-3)).toEqual(['-f', 'null', '-'])
    expect(worker.needs).toEqual([
      'filter:blackdetect',
      'filter:metadata',
      'filter:freezedetect',
      'filter:silencedetect'
    ])
  })

  it('leaves out a check set to 0, and its filter with it', () => {
    const argv = displayArgv(
      watcher(pipeline({ blackAfterSec: 0, silentAfterSec: 0, frozenAfterSec: 8 })).argv
    )
    expect(after(argv, '-vf')).toBe('fps=5,scale=320:-2,freezedetect=n=0.003:d=8')
    expect(argv).not.toContain('-af')
  })

  it('is not warned about losing a destination: it has none', () => {
    // Straight on a source, an ordinary output is told it will disconnect when the source drops.
    const plan = pipeline({}, ['obs>out', 'obs>alarm'])
    expect(plan.diagnostics.map((d) => `${d.code}:${d.nodeId}`)).toEqual([
      // The encoder is simply not wired into this arrangement.
      'graph.unused:enc',
      'restream.noFallback:out'
    ])
  })
})
