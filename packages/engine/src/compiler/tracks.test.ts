import { describe, expect, it } from 'vitest'
import { buildHubSetup } from '../hub/config'
import { slateArgs, slateFileName } from '../hub/slate'
import { displayArgv } from '../plan/resolve'
import { compile } from './compile'
import { doc } from './testing'
import type { NodeInput } from './testing'

const file = (audioTracks?: string): NodeInput => ({
  id: 'file',
  type: 'input.file',
  config: { path: 'C:\\media\\show.mkv', ...(audioTracks ? { audioTracks } : {}) }
})
const enc = (id = 'enc', config: Record<string, unknown> = {}): NodeInput => ({
  id,
  type: 'process.encode',
  config
})
const rtmp = (id: string, config: Record<string, unknown> = {}): NodeInput => ({
  id,
  type: 'output.rtmp',
  config: { url: 'rtmp://live.example.com/app', ...config }
})
const record = (config: Record<string, unknown> = {}): NodeInput => ({
  id: 'rec',
  type: 'output.record',
  config: { dir: 'C:\\recordings', ...config }
})
const udp = (config: Record<string, unknown> = {}): NodeInput => ({
  id: 'udp',
  type: 'output.udp',
  config: { host: '239.1.1.1', ...config }
})

const argvOf = (plan: ReturnType<typeof compile>, id: string) =>
  displayArgv(plan.workers.find((w) => w.id === id)!.argv)
/** The `-map` values of a command, in order. */
const maps = (argv: string[]) => argv.flatMap((a, i) => (a === '-map' ? [argv[i + 1]] : []))
const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]
const pathOf = (plan: ReturnType<typeof compile>, name: string) => plan.hubPaths.find((p) => p.name === name)!
const errors = (plan: ReturnType<typeof compile>) =>
  plan.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code}:${d.nodeId}:${d.field}`)

describe('choosing one audio track', () => {
  it('takes the first track by default, and lets a source with no sound through', () => {
    const plan = compile(doc([file(), rtmp('out')], ['file>out']))
    expect(maps(argvOf(plan, 'source:file'))).toEqual(['0:v:0', '0:a:0?'])
    expect(pathOf(plan, 'src/file').audioTracks).toBeUndefined()
    const out = argvOf(plan, 'egress:out')
    expect(maps(out)).toEqual(['0:v:0', '0:a:0?'])
    expect(after(out, '-rtmp_enhanced_codecs')).toBe('hvc1')
    const legacy = compile(doc([file(), rtmp('out')], ['file>out']), { enhancedRtmp: false })
    expect(argvOf(legacy, 'egress:out')).not.toContain('-rtmp_enhanced_codecs')
    expect(maps(argvOf(legacy, 'egress:out'))).toEqual(['0:v:0', '0:a:0?'])
  })

  it('picks another track by position, and insists that it exists', () => {
    const plan = compile(doc([file('2'), rtmp('out')], ['file>out']))
    // No "?": a file without a second track must fail and say so, not play on in silence.
    expect(maps(argvOf(plan, 'source:file'))).toEqual(['0:v:0', '0:a:1'])
    expect(pathOf(plan, 'src/file').audioTracks).toBeUndefined()
  })

  it('picks a track by its language label', () => {
    const plan = compile(doc([file(' SPA '), rtmp('out')], ['file>out']))
    expect(maps(argvOf(plan, 'source:file'))).toEqual(['0:v:0', '0:a:m:language:spa'])
  })

  it('is offered by every input that runs a process', () => {
    const inputs: NodeInput[] = [
      { id: 'a', type: 'input.srtCaller', config: { host: 'example.com', port: 9000, audioTracks: '3' } },
      { id: 'b', type: 'input.url', config: { url: 'rtsp://cam.local/1', audioTracks: '3' } },
      { id: 'c', type: 'input.url', config: { url: 'rtmp://example.com/live/x', audioTracks: '3' } },
      { id: 'd', type: 'input.url', config: { url: 'https://example.com/a.m3u8', audioTracks: '3' } },
      { id: 'e', type: 'input.udp', config: { audioTracks: '3' } }
    ]
    const outs = inputs.map((n) => rtmp(`out-${n.id}`))
    const plan = compile(
      doc(
        [...inputs, ...outs],
        inputs.map((n) => `${n.id}>out-${n.id}`)
      )
    )
    expect(errors(plan)).toEqual([])
    for (const n of inputs) expect(maps(argvOf(plan, `source:${n.id}`))).toEqual(['0:v:0', '0:a:2'])
  })

  it('refuses a list that is not track numbers or language codes', () => {
    for (const bad of ['0', 'english', '1;2', '1,,2', '1,2,3,4,5,6,7,8,9', 'all']) {
      const plan = compile(doc([file(bad), rtmp('out')], ['file>out']))
      expect(errors(plan), bad).toEqual(['config.invalid:file:audioTracks'])
    }
  })
})

describe('carrying several audio tracks', () => {
  const pipeline = (extra: NodeInput[] = [], edges: string[] = []) =>
    compile(
      doc(
        [file('2, 1, fra'), enc(), rtmp('first'), rtmp('second', { audioTrack: 2 }), record(), ...extra],
        ['file>enc', 'enc>first', 'enc>second', 'enc>rec', ...edges]
      )
    )

  it('brings them in in the order asked for, by position or language', () => {
    const plan = pipeline()
    expect(plan.diagnostics).toEqual([])
    expect(maps(argvOf(plan, 'source:file'))).toEqual(['0:v:0', '0:a:1', '0:a:0', '0:a:m:language:fra'])
    expect(pathOf(plan, 'src/file').audioTracks).toBe(3)
  })

  it('encodes every one of them, and renders a fallback slate with the same tracks', () => {
    const plan = pipeline()
    const argv = argvOf(plan, 'encode:enc')
    // Each is required: an encoder emitting fewer tracks than its slate would change format mid-stream.
    expect(maps(argv)).toEqual(['0:v:0', '0:a:0', '0:a:1', '0:a:2'])
    expect(argv).toContain('-vf')
    const stage = pathOf(plan, 'stage/enc')
    expect(stage.audioTracks).toBe(3)
    expect(stage.slate?.audioTracks).toBe(3)
    expect(plan.workers.find((w) => w.id === 'encode:enc')!.label).toContain('3 audio')

    const slate = slateArgs(stage.slate!, 'slate.mp4', true)
    expect(maps(slate)).toEqual(['0:v:0', '1:a:0', '1:a:0', '1:a:0'])
    expect(slateFileName(stage.slate!)).toMatch(/-3a\.mp4$/)
  })

  it('keeps them when a picture is composited in', () => {
    const logo: NodeInput = { id: 'logo', type: 'filter.image', config: { path: 'C:\\art\\logo.png' } }
    const plan = compile(doc([file('1, 2'), logo, enc(), record()], ['file>logo', 'logo>enc', 'enc>rec']))
    expect(maps(argvOf(plan, 'encode:enc'))).toEqual(['[vout]', '0:a:0', '0:a:1'])
  })

  it('sends each destination the tracks it asks for, from the one encoder', () => {
    const plan = pipeline()
    const first = argvOf(plan, 'egress:first')
    const second = argvOf(plan, 'egress:second')
    // The hub hands more than one audio track over RTMP only to a reader that asks for it.
    expect(after(first, '-rtmp_enhanced_codecs')).toBe('mp4a')
    expect(maps(first)).toEqual(['0:v:0', '0:a:0'])
    expect(maps(second)).toEqual(['0:v:0', '0:a:1'])
    expect(maps(argvOf(plan, 'egress:rec'))).toEqual(['0:v:0', '0:a:0', '0:a:1', '0:a:2'])
    // One encode feeds all three.
    expect(plan.workers.filter((w) => w.kind === 'encode')).toHaveLength(1)
  })

  it('reorders, drops and labels tracks at an output', () => {
    const plan = compile(
      doc(
        [file('1, 2, 3'), record({ audioTracks: '3, 1', audioLanguages: 'Spa, eng', format: 'ts' })],
        ['file>rec']
      )
    )
    expect(plan.diagnostics).toEqual([])
    const argv = argvOf(plan, 'egress:rec')
    expect(maps(argv)).toEqual(['0:v:0', '0:a:2', '0:a:0'])
    expect(after(argv, '-metadata:s:a:0')).toBe('language=spa')
    expect(after(argv, '-metadata:s:a:1')).toBe('language=eng')
  })

  it('asks the hub for H.265 and several audio tracks together', () => {
    const plan = compile(
      doc([file('1, 2'), enc('enc', { videoCodec: 'hevc' }), record()], ['file>enc', 'enc>rec'])
    )
    expect(after(argvOf(plan, 'egress:rec'), '-rtmp_enhanced_codecs')).toBe('hvc1,mp4a')
  })

  it('refuses an output that asks for a track the stream does not carry', () => {
    const tooFar = compile(doc([file('1, 2'), rtmp('out', { audioTrack: 3 })], ['file>out']))
    expect(errors(tooFar)).toEqual(['output.audioTrackMissing:out:audioTrack'])
    expect(tooFar.diagnostics[0]!.message).toContain('track 3')
    expect(tooFar.workers).toEqual([])

    const oneTrack = compile(doc([file(), record({ audioTracks: '2' })], ['file>rec']))
    expect(errors(oneTrack)).toEqual(['output.audioTrackMissing:rec:audioTracks'])
    expect(oneTrack.diagnostics[0]!.message).toContain('only one')
  })

  it('notes language labels that have no track to go on', () => {
    const plan = compile(doc([file(), record({ audioLanguages: 'eng, spa' })], ['file>rec']))
    expect(plan.diagnostics.map((d) => `${d.severity}:${d.code}`)).toEqual(['warning:output.languagesUnused'])
    expect(after(argvOf(plan, 'egress:rec'), '-metadata:s:a:0')).toBe('language=eng')
    expect(argvOf(plan, 'egress:rec')).not.toContain('-metadata:s:a:1')
  })

  it('takes the number of tracks an ingest sends from its settings, fallback included', () => {
    const obs: NodeInput = {
      id: 'obs',
      type: 'input.srtListen',
      config: { streamKey: { $secret: 'k' }, audioTrackCount: 2 }
    }
    const plan = compile(doc([obs, enc(), record()], ['obs>enc', 'enc>rec']))
    expect(pathOf(plan, 'src/obs').audioTracks).toBe(2)
    expect(maps(argvOf(plan, 'encode:enc'))).toEqual(['0:v:0', '0:a:0', '0:a:1'])
    const setup = buildHubSetup({
      paths: plan.hubPaths,
      runtime: { ports: { rtsp: 1, rtmp: 2, srt: 3, api: 4 }, user: 'engine', pass: 'x' },
      secrets: { k: 'key' },
      slateFiles: { 'stage/enc': '/s.mp4' }
    })
    // While the encoder is away the hub stands in with a stream of the same shape.
    expect(setup.paths['src/obs']!.alwaysAvailableTracks).toEqual([
      { codec: 'H264' },
      { codec: 'MPEG4Audio', sampleRate: 48000, channelCount: 2 },
      { codec: 'MPEG4Audio', sampleRate: 48000, channelCount: 2 }
    ])
  })

  it('can be generated by the test signal, one tone per track', () => {
    const bars: NodeInput = { id: 'bars', type: 'input.testPattern', config: { audioTrackCount: 3 } }
    const plan = compile(doc([bars, record()], ['bars>rec']))
    const argv = argvOf(plan, 'source:bars')
    expect(argv.filter((a) => a.startsWith('sine=')).map((a) => /frequency=(\d+)/.exec(a)![1])).toEqual([
      '1000',
      '440',
      '880'
    ])
    expect(maps(argv)).toEqual(['0:v:0', '1:a:0', '2:a:0', '3:a:0'])
    expect(pathOf(plan, 'src/bars').audioTracks).toBe(3)
    // One track is exactly the command it always was.
    const single = compile(doc([{ id: 'bars', type: 'input.testPattern' }, record()], ['bars>rec']))
    expect(maps(argvOf(single, 'source:bars'))).toEqual([])
  })
})

describe('MPEG-TS identifiers', () => {
  it('are left to ffmpeg unless set', () => {
    const argv = argvOf(compile(doc([file(), udp()], ['file>udp'])), 'egress:udp')
    expect(argv).not.toContain('-streamid')
    expect(argv).not.toContain('-mpegts_pmt_start_pid')
    expect(maps(argv)).toEqual(['0:v:0', '0:a:0?'])
  })

  it('set the PIDs, the service id and the names a receiver shows', () => {
    const plan = compile(
      doc(
        [
          file('1, 2'),
          udp({
            pmtPid: 480,
            videoPid: 481,
            audioPid: 482,
            serviceId: 7,
            serviceName: 'Channel One, HD',
            serviceProvider: 'Example TV',
            audioLanguages: 'eng, spa'
          })
        ],
        ['file>udp']
      )
    )
    expect(plan.diagnostics).toEqual([])
    const argv = argvOf(plan, 'egress:udp')
    expect(after(argv, '-mpegts_pmt_start_pid')).toBe('480')
    expect(argv.flatMap((a, i) => (a === '-streamid' ? [argv[i + 1]] : []))).toEqual([
      '0:481',
      '1:482',
      '2:483'
    ])
    expect(after(argv, '-mpegts_service_id')).toBe('7')
    // One argv element each, so punctuation in a name is just text.
    expect(argv).toContain('service_name=Channel One, HD')
    expect(argv).toContain('service_provider=Example TV')
    expect(after(argv, '-metadata:s:a:1')).toBe('language=spa')
    // Options belong to the output: they sit before its address.
    expect(argv.indexOf('-streamid')).toBeLessThan(argv.length - 1)
    expect(argv[argv.length - 1]).toMatch(/^udp:\/\//)
  })

  it('fix the stream order whenever a PID is set, since PIDs go by position', () => {
    const plan = compile(
      doc(
        [
          file(),
          { id: 'srt', type: 'output.srt', config: { host: 'example.com', port: 9000, videoPid: 500 } }
        ],
        ['file>srt']
      )
    )
    const argv = argvOf(plan, 'egress:srt')
    expect(maps(argv)).toEqual(['0:v:0', '0:a:0?'])
    // Every PID is written out, so the chosen one cannot land on a default.
    expect(after(argv, '-mpegts_pmt_start_pid')).toBe('4096')
    expect(argv.flatMap((a, i) => (a === '-streamid' ? [argv[i + 1]] : []))).toEqual(['0:500', '1:257'])
  })

  it('refuse two streams on one PID, and PIDs out of range', () => {
    const clash = compile(doc([file('1, 2'), udp({ videoPid: 258 })], ['file>udp']))
    expect(errors(clash)).toEqual(['output.pidClash:udp:audioPid'])
    expect(clash.diagnostics[0]!.message).toBe(
      'PID 258 is used for both video and audio track 2. Give each its own.'
    )
    const high = compile(doc([file('1, 2'), udp({ audioPid: 8186 })], ['file>udp']))
    expect(errors(high)).toEqual(['output.pidRange:udp:audioPid'])
    const reserved = compile(doc([file(), udp({ pmtPid: 16 })], ['file>udp']))
    expect(errors(reserved)).toEqual(['config.invalid:udp:pmtPid'])
  })
})

describe('what travels with the picture', () => {
  it('tells the software H.265 encoder to keep closed captions, which it drops by default', () => {
    const hevc = argvOf(
      compile(doc([file(), enc('enc', { videoCodec: 'hevc' }), rtmp('out')], ['file>enc', 'enc>out'])),
      'encode:enc'
    )
    expect(after(hevc, '-a53cc')).toBe('1')
    // libx264 keeps them without being asked.
    const avc = argvOf(compile(doc([file(), enc(), rtmp('out')], ['file>enc', 'enc>out'])), 'encode:enc')
    expect(avc).not.toContain('-a53cc')
  })

  it("has MPEG-TS outputs start after a one-second look at the hub stream, not ffmpeg's five", () => {
    const argv = argvOf(compile(doc([file(), udp()], ['file>udp'])), 'egress:udp')
    expect(argv.slice(argv.indexOf('-analyzeduration'), argv.indexOf('-i') + 1)).toEqual([
      '-analyzeduration',
      '1000000',
      '-i'
    ])
  })
})
