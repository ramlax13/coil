import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AudioLevels, PreviewSink, PreviewStatus } from '@coil/schema'
import { fakeSpawner } from '../supervisor/testing'
import { MonitorManager, monitorArgv } from './monitor'
import type { PreviewTarget } from './monitor'
import { MpjpegParser, parseLoudnessLine } from './parse'

const part = (jpeg: Uint8Array): Buffer =>
  Buffer.concat([
    Buffer.from(`--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: ${jpeg.length}\r\n\r\n`),
    jpeg,
    Buffer.from('\r\n')
  ])
const picture = (fill: number, size = 300): Buffer => Buffer.alloc(size, fill)

describe('MpjpegParser', () => {
  it('splits a stream into pictures however the bytes are chunked', () => {
    const a = picture(1, 5000)
    // A picture whose data contains the header terminator must not confuse the parser.
    const b = Buffer.concat([picture(2, 10), Buffer.from('\r\n\r\n--ffmpeg\r\n'), picture(3, 10)])
    const stream = Buffer.concat([part(a), part(b), part(picture(4, 1))])
    for (const step of [1, 7, 64, 4096, stream.length]) {
      const frames: Buffer[] = []
      const parser = new MpjpegParser((jpeg) => frames.push(Buffer.from(jpeg)))
      for (let i = 0; i < stream.length; i += step) parser.push(stream.subarray(i, i + step))
      expect(
        frames.map((f) => f.length),
        `chunks of ${step}`
      ).toEqual([5000, b.length, 1])
      expect(frames[1]!.equals(b)).toBe(true)
    }
  })

  it('rejects a stream that is not multipart JPEG instead of buffering it forever', () => {
    const parser = new MpjpegParser(() => {})
    expect(() => parser.push(Buffer.alloc(4096, 65))).toThrow(/multipart/)
    const noLength = new MpjpegParser(() => {})
    expect(() => noLength.push(Buffer.from('--ffmpeg\r\nContent-type: image/jpeg\r\n\r\n'))).toThrow(/length/)
  })
})

describe('parseLoudnessLine', () => {
  it('reads loudness and per-channel peaks from ffmpeg', () => {
    // Captured from ffmpeg 8.0 with `ebur128=peak=true`.
    const line =
      '[Parsed_ebur128_0 @ 00000224b07f0740] t: 3.999979   TARGET:-23 LUFS    M: -21.1 S: -21.2     I: -21.3 LUFS       LRA:   1.5 LU  FTPK: -21.1 -20.9 dBFS  TPK: -20.3 -20.3 dBFS'
    expect(parseLoudnessLine(line)).toEqual({
      momentary: -21.1,
      shortTerm: -21.2,
      integrated: -21.3,
      range: 1.5,
      peaks: [-21.1, -20.9]
    })
  })

  it('reports nothing-to-measure as null, not as a very quiet number', () => {
    const start =
      '[Parsed_ebur128_0 @ 0] t: 0.0999792  TARGET:-23 LUFS    M:-120.7 S:-120.7     I: -70.0 LUFS       LRA:   0.0 LU  FTPK: -20.3 -20.3 dBFS  TPK: -20.3 -20.3 dBFS'
    expect(parseLoudnessLine(start)).toMatchObject({ momentary: null, shortTerm: null, integrated: null })
    const silent =
      '[Parsed_ebur128_0 @ 0] t: 2.5  TARGET:-23 LUFS    M:-120.7 S:-120.7     I: -70.0 LUFS       LRA:   0.0 LU  FTPK:   -inf   -inf dBFS  TPK:   -inf   -inf dBFS'
    expect(parseLoudnessLine(silent)?.peaks).toEqual([null, null])
  })

  it('handles one channel and six, and ignores every other line', () => {
    const mono =
      '[x] t: 1  TARGET:-23 LUFS    M: -18.0 S: -18.0     I: -18.0 LUFS       LRA:   0.0 LU  FTPK: -15.0 dBFS  TPK: -15.0 dBFS'
    expect(parseLoudnessLine(mono)?.peaks).toEqual([-15])
    const surround = mono.replace('FTPK: -15.0 dBFS', 'FTPK: -1.0 -2.0 -3.0 -4.0 -5.0 -6.0 dBFS')
    expect(parseLoudnessLine(surround)?.peaks).toEqual([-1, -2, -3, -4, -5, -6])
    expect(parseLoudnessLine("Input #0, rtsp, from 'rtsp://127.0.0.1/x':")).toBeUndefined()
    expect(parseLoudnessLine('[Parsed_ebur128_0 @ 0] Summary:')).toBeUndefined()
  })
})

describe('monitorArgv', () => {
  it('decodes over RTSP, sends pictures to stdout, and survives a stream with no sound', () => {
    const argv = monitorArgv('rtsp://engine:pw@127.0.0.1:8554/stage/enc')
    expect(argv.join(' ')).toContain('-rtsp_transport tcp -i rtsp://engine:pw@127.0.0.1:8554/stage/enc')
    expect(argv.join(' ')).toContain('-f mpjpeg pipe:1')
    // Pictures always fit a small box, whatever shape the stream is.
    expect(argv).toContain('fps=15,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2')
    // The audio map is optional, and the meter's output carries a video copy so it is never empty.
    expect(argv.slice(-11)).toEqual([
      ...['-map', '0:v:0', '-c:v', 'copy', '-map', '0:a:0?'],
      ...['-af', 'ebur128=peak=true', '-f', 'null', '-']
    ])
    // stdout carries pictures, so progress must not be sent there as it is for pipeline workers.
    expect(argv).not.toContain('-progress')
  })
})

describe('MonitorManager', () => {
  const target = (path: string, extra: Partial<PreviewTarget> = {}): PreviewTarget => ({
    path,
    url: `rtsp://engine:secretpw@127.0.0.1:1/${path}`,
    redactedUrl: `rtsp://engine:***@127.0.0.1:1/${path}`,
    ready: true,
    ...extra
  })
  const viewer = () => {
    const seen = { frames: [] as number[], levels: [] as AudioLevels[], statuses: [] as PreviewStatus[] }
    const sink: PreviewSink = {
      frame: (jpeg) => seen.frames.push(jpeg.length),
      levels: (l) => seen.levels.push(l),
      status: (s) => seen.statuses.push(s)
    }
    return { sink, seen, last: () => seen.statuses[seen.statuses.length - 1] }
  }
  const setup = (targets: Record<string, PreviewTarget | null>) => {
    const fake = fakeSpawner()
    const spawned: number[] = []
    const exited: (number | undefined)[] = []
    const logged: string[] = []
    const manager = new MonitorManager({
      ffmpeg: () => 'ffmpeg',
      spawn: fake.spawn,
      resolve: (nodeId) => targets[nodeId] ?? null,
      timings: { stallMs: 10_000, retryMs: 1_500 },
      onSpawn: (pid) => spawned.push(pid),
      onExit: (pid) => exited.push(pid),
      log: (line) => logged.push(line),
      redact: (text) => text.split('secretpw').join('***')
    })
    return { manager, fake, spawned, exited, logged, targets }
  }

  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('starts nothing for a block that is not running, and says why', () => {
    const { manager, fake } = setup({})
    const v = viewer()
    manager.open('ghost', v.sink)
    expect(fake.children).toHaveLength(0)
    expect(v.last()).toEqual({ state: 'idle', detail: 'Start the pipeline to see this block' })
  })

  it('waits for the stream, then starts when it is there', () => {
    const { manager, fake, targets } = setup({
      cam: target('src/cam', { ready: false, waitingFor: 'the encoder to connect' })
    })
    const v = viewer()
    manager.open('cam', v.sink)
    expect(fake.children).toHaveLength(0)
    expect(v.last()).toEqual({ state: 'waiting', detail: 'Waiting for the encoder to connect' })

    targets.cam = target('src/cam')
    manager.refresh()
    expect(fake.children).toHaveLength(1)
    expect(v.last()).toEqual({ state: 'starting' })
    // Unchanged state is not repeated on every refresh.
    manager.refresh()
    manager.refresh()
    expect(v.seen.statuses).toHaveLength(2)
  })

  it('goes live on the first picture and passes pictures and levels on', () => {
    const { manager, fake } = setup({ enc: target('stage/enc') })
    const v = viewer()
    manager.open('enc', v.sink)
    const child = fake.last()
    expect(child.argv).toContain('rtsp://engine:secretpw@127.0.0.1:1/stage/enc')

    child.stdoutBytes(part(picture(9, 1234)))
    expect(v.last()).toEqual({ state: 'live' })
    expect(v.seen.frames).toEqual([1234])
    child.stderr(
      '[Parsed_ebur128_0 @ 0] t: 1  TARGET:-23 LUFS    M: -18.0 S: -18.5     I: -19.0 LUFS       LRA:   0.0 LU  FTPK: -15.0 -16.0 dBFS  TPK: -15.0 -15.0 dBFS\n'
    )
    expect(v.seen.levels).toEqual([
      { momentary: -18, shortTerm: -18.5, integrated: -19, range: 0, peaks: [-15, -16] }
    ])
  })

  it('shares one process between everyone watching the same stream, and stops it with the last viewer', () => {
    // A text block and its encoder show the same stream: the encoder's output.
    const { manager, fake, spawned, exited } = setup({
      enc: target('stage/enc'),
      title: target('stage/enc', { shows: 'enc' })
    })
    const a = viewer()
    const b = viewer()
    const closeA = manager.open('enc', a.sink)
    const closeB = manager.open('title', b.sink)
    expect(fake.children).toHaveLength(1)
    fake.last().stdoutBytes(part(picture(1)))
    expect(a.seen.frames).toHaveLength(1)
    expect(b.seen.frames).toHaveLength(1)
    expect(b.last()).toEqual({ state: 'live', shows: 'enc' })
    expect(a.last()).toEqual({ state: 'live' }) // the encoder's own viewer is looking at itself

    closeA()
    expect(fake.last().killed).toBe(false)
    fake.last().stdoutBytes(part(picture(1)))
    expect(a.seen.frames).toHaveLength(1) // a closed viewer gets nothing more
    expect(b.seen.frames).toHaveLength(2)

    closeB()
    expect(fake.last().killed).toBe(true)
    expect(exited).toEqual(spawned)
    // Closing twice is harmless.
    closeB()
    // …and it does not come back on its own.
    vi.advanceTimersByTime(60_000)
    expect(fake.children).toHaveLength(1)
  })

  it('retries after an exit, reporting the reason without the credential', () => {
    const { manager, fake, logged } = setup({ enc: target('stage/enc') })
    const v = viewer()
    manager.open('enc', v.sink)
    const first = fake.last()
    first.stdoutBytes(part(picture(1)))
    first.stderr('[rtsp @ 0] rtsp://engine:secretpw@127.0.0.1:1/stage/enc: Connection reset by peer\n')
    first.exit(1)
    expect(v.last()).toEqual({
      state: 'starting',
      detail: 'rtsp://engine:***@127.0.0.1:1/stage/enc: Connection reset by peer'
    })
    expect(logged.join('\n')).not.toContain('secretpw')
    expect(fake.children).toHaveLength(1)

    vi.advanceTimersByTime(1_500)
    expect(fake.children).toHaveLength(2)
    fake.last().stdoutBytes(part(picture(1)))
    expect(v.last()).toEqual({ state: 'live' })
  })

  it('kills a monitor that stops producing pictures, however alive the process looks', () => {
    const { manager, fake } = setup({ enc: target('stage/enc') })
    manager.open('enc', viewer().sink)
    const child = fake.last()
    child.stdoutBytes(part(picture(1)))
    vi.advanceTimersByTime(9_000)
    child.stdoutBytes(part(picture(1)))
    vi.advanceTimersByTime(9_000)
    expect(child.killed).toBe(false) // each picture resets the clock
    // Meter readings alone are not evidence of pictures.
    child.stderr(
      '[Parsed_ebur128_0 @ 0] t: 1  TARGET:-23 LUFS    M: -18.0 S: -18.0     I: -18.0 LUFS       LRA:   0.0 LU  FTPK: -15.0 dBFS  TPK: -15.0 dBFS\n'
    )
    vi.advanceTimersByTime(1_500)
    expect(child.killed).toBe(true)
    vi.advanceTimersByTime(1_500)
    expect(fake.children).toHaveLength(2)
  })

  it('follows the stream when its address changes or it goes away', async () => {
    const { manager, fake, targets } = setup({ enc: target('stage/enc') })
    const v = viewer()
    manager.open('enc', v.sink)
    const first = fake.last()
    first.stdoutBytes(part(picture(1)))

    // The hub came back on another port.
    targets.enc = { ...target('stage/enc'), url: 'rtsp://engine:secretpw@127.0.0.1:2/stage/enc' }
    manager.refresh()
    expect(first.killed).toBe(true)
    expect(fake.children).toHaveLength(2)
    expect(fake.last().argv).toContain('rtsp://engine:secretpw@127.0.0.1:2/stage/enc')
    expect(v.last()).toEqual({ state: 'starting' })

    // The pipeline was stopped: the viewer stays open and is told, the process is gone.
    targets.enc = null
    await manager.settle()
    expect(fake.last().killed).toBe(true)
    expect(manager.pids()).toEqual([])
    expect(v.last()).toMatchObject({ state: 'idle' })
    vi.advanceTimersByTime(60_000)
    expect(fake.children).toHaveLength(2)
  })

  it('is not brought down by a viewer that throws, or by garbage on stdout', () => {
    const { manager, fake } = setup({ enc: target('stage/enc') })
    const good = viewer()
    manager.open('enc', {
      frame: () => {
        throw new Error('connection closed')
      },
      levels: () => {},
      status: () => {}
    })
    manager.open('enc', good.sink)
    fake.last().stdoutBytes(part(picture(1)))
    expect(good.seen.frames).toHaveLength(1)

    fake.last().stdoutBytes(Buffer.alloc(5000, 65))
    expect(fake.last().killed).toBe(true)
  })

  it('close() stops everything', async () => {
    const { manager, fake } = setup({ a: target('src/a'), b: target('src/b') })
    manager.open('a', viewer().sink)
    manager.open('b', viewer().sink)
    expect(manager.pids()).toHaveLength(2)
    await manager.close()
    expect(fake.children.every((c) => c.killed)).toBe(true)
    expect(manager.pids()).toEqual([])
  })
})
