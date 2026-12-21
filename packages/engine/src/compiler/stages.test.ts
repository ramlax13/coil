import { describe, expect, it } from 'vitest'
import { displayArgv, resolveArgv } from '../plan/resolve'
import { compile } from './compile'
import { doc } from './testing'
import type { NodeInput } from './testing'

const obs: NodeInput = { id: 'obs', type: 'input.rtmpListen', config: { streamKey: { $secret: 'obs_key' } } }
const enc = (id = 'enc', config: Record<string, unknown> = {}): NodeInput => ({
  id,
  type: 'process.encode',
  config
})
const out = (id = 'out'): NodeInput => ({
  id,
  type: 'output.rtmp',
  config: { url: 'rtmp://live.example.com/app', streamKey: { $secret: `${id}_key` } }
})
const crop: NodeInput = { id: 'crop', type: 'filter.crop', config: { aspect: '9:16' } }
const title: NodeInput = {
  id: 'title',
  type: 'filter.text',
  config: { text: 'Friday show', background: false }
}
const loud: NodeInput = { id: 'loud', type: 'filter.loudness', config: {} }
const logo: NodeInput = { id: 'logo', type: 'filter.image', config: { path: 'C:\\art\\logo.png' } }

const codes = (plan: ReturnType<typeof compile>) =>
  plan.diagnostics.map((d) => `${d.severity}:${d.code}:${d.nodeId}`)
const argvOf = (plan: ReturnType<typeof compile>, id: string) =>
  displayArgv(plan.workers.find((w) => w.id === id)!.argv)
const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]

/**
 * Design §4.1: an encode worker is one per *stage*, a maximal chain of
 * processing blocks. However many picture and sound blocks sit in front of an
 * encoder, the stream is decoded once and encoded once.
 */
describe('filter chains', () => {
  it('fold into the encoder they lead to: one process, one decode, one encode', () => {
    const plan = compile(
      doc(
        [obs, crop, title, loud, enc(), out()],
        ['obs>crop', 'crop>title', 'title>loud', 'loud>enc', 'enc>out']
      )
    )
    expect(plan.diagnostics).toEqual([])
    expect(plan.workers.map((w) => w.id)).toEqual(['encode:enc', 'egress:out'])
    // Filters publish nothing to the hub: decoded pictures never leave the process.
    expect(plan.hubPaths.map((p) => p.name)).toEqual(['src/obs', 'stage/enc'])

    const worker = plan.workers[0]!
    expect(worker).toMatchObject({
      reads: 'src/obs',
      writes: 'stage/enc',
      nodeIds: ['crop', 'title', 'loud', 'enc']
    })
    expect(worker.needs).toEqual([
      'encoder:libx264',
      'encoder:aac',
      'filter:asetpts',
      'filter:aresample',
      'filter:drawtext',
      'filter:loudnorm'
    ])

    const argv = argvOf(plan, 'encode:enc')
    expect(after(argv, '-vf')).toBe(
      [
        "crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)':x='(iw-ow)*0.5':y='(ih-oh)*0.5'",
        'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30',
        'drawtext=text=Friday show:expansion=none:fontsize=36:fontcolor=0xffffff:x=22:y=h-text_h-22:font=Arial',
        'format=yuv420p'
      ].join(',')
    )
    expect(after(argv, '-af')).toMatch(
      /^loudnorm=I=-14:TP=-1\.5:LRA=11,asetpts='[^']+',aresample=48000:async=96:min_hard_comp=0\.055:min_comp=0\.006,asetpts=STARTPTS\+round\(N\/SR\/TB\)$/
    )
    // Still the encoder the design calls for.
    expect(argv.slice(0, 5)).toEqual(['-use_wallclock_as_timestamps', '1', '-rtsp_transport', 'tcp', '-i'])
  })

  it('leave a plain encoder exactly as it was', () => {
    const plan = compile(doc([obs, enc(), out()], ['obs>enc', 'enc>out']))
    const argv = argvOf(plan, 'encode:enc')
    expect(after(argv, '-vf')).toBe(
      'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p'
    )
    expect(argv).not.toContain('-filter_complex')
    expect(plan.workers[0]!.nodeIds).toEqual(['enc'])
  })

  it('keep a live source available while it is gone, because an encoder still absorbs the fallback', () => {
    const plan = compile(doc([obs, title, enc(), out()], ['obs>title', 'title>enc', 'enc>out']))
    expect(plan.hubPaths.find((p) => p.name === 'src/obs')?.alwaysAvailable).toBe(true)
    expect(codes(plan)).toEqual([])
  })

  it('add an image as a second input of the same process', () => {
    const plan = compile(
      doc([obs, logo, title, enc(), out()], ['obs>logo', 'logo>title', 'title>enc', 'enc>out'])
    )
    expect(plan.diagnostics).toEqual([])
    const argv = argvOf(plan, 'encode:enc')
    const inputs = argv.flatMap((a, i) => (a === '-i' ? [argv[i + 1]] : []))
    expect(inputs).toEqual(['rtsp://<hub>/src/obs', 'C:/art/logo.png'])
    // Wall-clock timestamps are for the live input only, so they must come before it and nothing else.
    expect(argv.indexOf('-use_wallclock_as_timestamps')).toBe(0)
    expect(after(argv, '-filter_complex')).toBe(
      [
        '[0:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[base1]',
        '[1:v]scale=192:-1,format=rgba[over1]',
        '[base1][over1]overlay=W-w-22:22:eof_action=repeat,drawtext=text=Friday show:expansion=none:fontsize=36:fontcolor=0xffffff:x=22:y=h-text_h-22:font=Arial,format=yuv420p[vout]'
      ].join(';')
    )
    expect(argv.join(' ')).toContain('-map [vout] -map 0:a:0?')
  })

  it('shared by two encoders run in both, each sized for its own output', () => {
    const plan = compile(
      doc(
        [
          obs,
          title,
          enc('hd', { width: 1920, height: 1080 }),
          enc('sd', { width: 640, height: 360 }),
          out('a'),
          out('b')
        ],
        ['obs>title', 'title>hd', 'title>sd', 'hd>a', 'sd>b']
      )
    )
    expect(plan.diagnostics).toEqual([])
    expect(plan.workers.filter((w) => w.kind === 'encode').map((w) => [w.id, w.nodeIds, w.reads])).toEqual([
      ['encode:hd', ['title', 'hd'], 'src/obs'],
      ['encode:sd', ['title', 'sd'], 'src/obs']
    ])
    expect(after(argvOf(plan, 'encode:hd'), '-vf')).toContain('fontsize=54')
    expect(after(argvOf(plan, 'encode:sd'), '-vf')).toContain('fontsize=18')
  })

  it('after one encoder and before the next belong to the next', () => {
    const plan = compile(
      doc(
        [obs, enc('main'), title, enc('small'), out()],
        ['obs>main', 'main>title', 'title>small', 'small>out']
      )
    )
    expect(plan.diagnostics).toEqual([])
    expect(plan.workers.map((w) => [w.id, w.nodeIds, w.reads])).toEqual([
      ['encode:main', ['main'], 'src/obs'],
      ['encode:small', ['title', 'small'], 'stage/main'],
      ['egress:out', ['out'], 'stage/small']
    ])
  })

  it('cannot feed an output directly: there would be nothing to encode the result', () => {
    const plan = compile(doc([obs, title, out()], ['obs>title', 'title>out']))
    expect(plan.workers).toEqual([])
    const error = plan.diagnostics.find((d) => d.code === 'graph.filterNeedsEncoder')
    expect(error).toMatchObject({ severity: 'error', nodeId: 'out' })
    expect(error?.message).toMatch(/Put an Encoder between them/)
  })

  it('that lead to no encoder are left out, with a note, while the rest runs', () => {
    const plan = compile(doc([obs, enc(), out(), title], ['obs>enc', 'enc>out', 'obs>title']))
    expect(codes(plan)).toEqual(['warning:graph.unused:title'])
    expect(plan.workers[0]!.nodeIds).toEqual(['enc'])
  })

  it('block the run when one in use is misconfigured, naming the field', () => {
    const blank: NodeInput = { id: 'title', type: 'filter.text', config: {} }
    const plan = compile(doc([obs, blank, enc(), out()], ['obs>title', 'title>enc', 'enc>out']))
    expect(plan.workers).toEqual([])
    expect(plan.diagnostics).toContainEqual({
      severity: 'error',
      code: 'config.invalid',
      message: 'Text overlay: Text is required',
      nodeId: 'title',
      field: 'text'
    })
  })

  it('restart only their encoder when edited: outputs keep their identity', () => {
    const build = (text: string) =>
      compile(doc([obs, { ...title, config: { text } }, enc(), out()], ['obs>title', 'title>enc', 'enc>out']))
    const before = build('Friday show')
    const edited = build('Saturday show')
    const hash = (plan: ReturnType<typeof compile>, id: string) =>
      plan.workers.find((w) => w.id === id)!.specHash
    expect(hash(edited, 'encode:enc')).not.toBe(hash(before, 'encode:enc'))
    expect(hash(edited, 'egress:out')).toBe(hash(before, 'egress:out'))
  })
})

describe('codecs', () => {
  it('H.265 on a GPU: slate rendered to match, GPU checked before start, destination warned', () => {
    const plan = compile(
      doc(
        [obs, enc('enc', { videoCodec: 'hevc', hardware: 'nvidia', fps: 59.94 }), out()],
        ['obs>enc', 'enc>out']
      )
    )
    expect(plan.hubPaths.find((p) => p.name === 'stage/enc')?.slate).toEqual({
      width: 1280,
      height: 720,
      fps: 59.94,
      sampleRate: 48000,
      videoCodec: 'hevc'
    })
    const worker = plan.workers[0]!
    expect(worker.label).toBe('Encode 1280x720@59.94 4500k H.265 NVIDIA GPU')
    expect(worker.needs).toEqual([
      'encoder:libx265',
      'encoder:aac',
      'hardware:hevc_nvenc',
      'filter:asetpts',
      'filter:aresample'
    ])
    const argv = argvOf(plan, 'encode:enc')
    expect(after(argv, '-c:v')).toBe('hevc_nvenc')
    expect(after(argv, '-g')).toBe('120')
    expect(after(argv, '-vf')).toContain('fps=60000/1001')
    expect(codes(plan)).toEqual(['warning:output.hevcOverRtmp:out'])
    // The hub only hands H.265 over RTMP to a reader that asks for it.
    expect(argvOf(plan, 'egress:out').join(' ')).toContain(
      '-rtmp_enhanced_codecs hvc1 -i rtmp://<hub>/stage/enc'
    )
  })

  it('H.264 raises no such warning, and what a worker needs is not part of its identity', () => {
    const plan = compile(doc([obs, enc(), out()], ['obs>enc', 'enc>out']))
    expect(plan.diagnostics).toEqual([])
    expect(argvOf(plan, 'egress:out')).not.toContain('-rtmp_enhanced_codecs')
    const { needs: _needs, specHash, id: _id, nodeIds: _n, label: _l, ...spec } = plan.workers[0]!
    expect(Object.keys(spec).sort()).toEqual(['argv', 'kind', 'reads', 'restart', 'writes'])
    expect(specHash).toMatch(/^[0-9a-f]{16}$/)
  })

  it('fill-and-crop and blended frame rate conversion change only the fitting filters', () => {
    const plan = compile(
      doc(
        [obs, enc('enc', { width: 1080, height: 1920, fit: 'crop', frameRateConversion: 'blend' }), out()],
        ['obs>enc', 'enc>out']
      )
    )
    expect(after(argvOf(plan, 'encode:enc'), '-vf')).toBe(
      'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,framerate=fps=30,format=yuv420p'
    )
  })
})

describe('secrets in URLs', () => {
  it('are percent-encoded where they are used and masked where they are shown', () => {
    const cam: NodeInput = {
      id: 'cam',
      type: 'input.url',
      config: { url: 'rtsp://192.168.1.20/stream1', username: 'admin', password: { $secret: 'cam_pw' } }
    }
    const plan = compile(doc([cam, enc(), out()], ['cam>enc', 'enc>out']))
    const worker = plan.workers.find((w) => w.id === 'source:cam')!
    expect(JSON.stringify(plan)).not.toContain('p@ss')
    const hub = { ports: { rtsp: 1, rtmp: 2, srt: 3 }, user: 'engine', pass: 'x' }
    const { argv, redacted } = resolveArgv(worker.argv, { hub, secrets: { cam_pw: 'p@ss:w/rd' } })
    // An @ or : in the password must not be read as the end of the login.
    expect(argv).toContain('rtsp://admin:p%40ss%3Aw%2Frd@192.168.1.20/stream1')
    expect(redacted).toContain('rtsp://admin:***@192.168.1.20/stream1')
    expect(redacted.join(' ')).not.toMatch(/p@ss|p%40ss/)
  })
})
