import { describe, expect, it } from 'vitest'
import type { Arg } from '@coil/schema'
import type { BlockDef, FilterStep, Frame, PlanContext } from './define'
import { filterPath, filterValue, fpsRational, gopFrames, pathFieldsOf } from './fields'
import { buildGraph } from './graph'
import {
  blocks,
  clockFilter,
  colorSpaceFilter,
  cropFilter,
  imageFilter,
  lutFilter,
  recordOutput,
  rtspOutput,
  testPatternInput,
  textFilter,
  udpInput,
  udpOutput,
  urlInput,
  videoEncoder
} from './index'

const HD: Frame = { width: 1280, height: 720, fps: 30 }

const ctx = (extra: Partial<PlanContext> = {}): PlanContext => ({
  nodeId: 'n',
  settings: { keepAliveOnSourceLoss: true },
  self: 'src/n',
  upstream: 'stage/up',
  upstreamAudioTracks: 1,
  filters: () => [],
  hub: (path, proto, mode) => ({ hub: { path, proto, mode } }),
  ...extra
})

/** Plan a block from raw config, the way the compiler does: parse first, then plan. */
const plan = (block: BlockDef, config: Record<string, unknown>, extra: Partial<PlanContext> = {}) =>
  block.plan(block.config.parse(config), ctx(extra))
const step = (block: BlockDef, config: Record<string, unknown> = {}, frame: Frame = HD): FilterStep => {
  const filter = plan(block, config, { frame }).filter
  if (!filter) throw new Error(`${block.type} produced no filter`)
  return filter
}
const flat = (argv: readonly Arg[]): string[] =>
  argv.map((a) =>
    typeof a === 'string'
      ? a
      : a
          .map((p) =>
            typeof p === 'string' ? p : 'secret' in p ? `<${p.secret}>` : `<${p.hub.proto}:${p.hub.path}>`
          )
          .join('')
  )

const FIT = ['scale=1280:720', 'setsar=1']
const graph = (steps: FilterStep[]) =>
  buildGraph(steps, { fit: FIT, rate: 'fps=30', finish: ['format=yuv420p'] }, ['aresample=48000'])

describe('filter graph text', () => {
  it('escapes a value for both levels ffmpeg unescapes at', () => {
    // The worked example from ffmpeg's "Notes on filtergraph escaping".
    expect(filterValue("this is a 'string': may contain one, or more, special characters")).toBe(
      "this is a \\\\\\'string\\\\\\'\\\\: may contain one\\, or more\\, special characters"
    )
    expect(filterValue('plain text 100%')).toBe('plain text 100%')
    expect(filterValue('[live]; a\\b')).toBe('\\[live\\]\\; a\\\\\\\\b')
  })

  it('writes Windows paths with forward slashes, so only the drive colon needs escaping', () => {
    expect(filterPath('C:\\luts\\my look.cube')).toBe('C\\\\:/luts/my look.cube')
    expect(filterPath('/home/me/look.cube')).toBe('/home/me/look.cube')
  })

  it('gives broadcast frame rates exactly', () => {
    expect(fpsRational(29.97)).toBe('30000/1001')
    expect(fpsRational(59.94)).toBe('60000/1001')
    expect(fpsRational(23.976)).toBe('24000/1001')
    expect(fpsRational(25)).toBe('25')
    expect(gopFrames(29.97, 2)).toBe(60)
  })
})

describe('buildGraph', () => {
  it('with no filter blocks is just fit, frame rate and pixel format', () => {
    const g = graph([])
    expect(g.video).toEqual([
      ...['-map', '0:v:0', '-map', '0:a:0?'],
      ...['-vf', 'scale=1280:720,setsar=1,fps=30,format=yuv420p']
    ])
    expect(g.audio).toEqual(['-af', 'aresample=48000'])
    expect(g.inputs).toEqual([])
  })

  it('runs blocks in order and fits the picture before the first one that draws in output pixels', () => {
    const g = graph([
      { video: ['bwdif'] },
      { video: ['drawtext=text=hi'], space: 'frame' },
      { video: ['eq=gamma=1.1'] }
    ])
    expect(g.video.at(-1)).toBe(
      'bwdif,scale=1280:720,setsar=1,fps=30,drawtext=text=hi,eq=gamma=1.1,format=yuv420p'
    )
  })

  it('fits again at the end when a block changed the shape after the picture was fitted', () => {
    const g = graph([
      { video: ['drawtext=text=hi'], space: 'frame' },
      { video: ['crop=9:16'], reshapes: true }
    ])
    // The frame rate is converted once; only the size needs redoing.
    expect(g.video.at(-1)).toBe(
      'scale=1280:720,setsar=1,fps=30,drawtext=text=hi,crop=9:16,scale=1280:720,setsar=1,format=yuv420p'
    )
  })

  it('does not fit twice when the shape changes before anything is drawn', () => {
    const g = graph([
      { video: ['crop=9:16'], reshapes: true },
      { video: ['drawtext=text=hi'], space: 'frame' }
    ])
    expect(g.video.at(-1)).toBe('crop=9:16,scale=1280:720,setsar=1,fps=30,drawtext=text=hi,format=yuv420p')
  })

  it('composites overlaid pictures as extra inputs, numbered in the order they appear', () => {
    const overlay = (file: string): FilterStep => ({
      space: 'frame',
      overlay: { input: ['-i', file], prepare: ['scale=100:-1'], place: 'overlay=10:10' }
    })
    const g = graph([{ video: ['hflip'] }, overlay('/a.png'), { video: ['eq=gamma=2'] }, overlay('/b.png')])
    expect(g.inputs).toEqual(['-i', '/a.png', '-i', '/b.png'])
    expect(g.video).toEqual([
      '-filter_complex',
      [
        '[0:v]hflip,scale=1280:720,setsar=1,fps=30[base1]',
        '[1:v]scale=100:-1[over1]',
        '[base1][over1]overlay=10:10,eq=gamma=2[base2]',
        '[2:v]scale=100:-1[over2]',
        '[base2][over2]overlay=10:10,format=yuv420p[vout]'
      ].join(';'),
      '-map',
      '[vout]',
      '-map',
      '0:a:0?'
    ])
    expect(g.needs).toContain('filter:overlay')
  })

  it('chains sound filters ahead of the encoder own resampling, and collects what the chain needs', () => {
    const g = graph([
      { audio: ['volume=3dB'], needs: ['filter:b'] },
      { audio: ['loudnorm'], needs: ['filter:a', 'filter:b'] }
    ])
    expect(g.audio).toEqual(['-af', 'volume=3dB,loudnorm,aresample=48000'])
    expect(g.needs).toEqual(['filter:a', 'filter:b'])
  })
})

describe('picture blocks', () => {
  it('every filter block plans a step from its defaults (or a minimal config), with a picture format given', () => {
    const minimal: Record<string, Record<string, unknown>> = {
      'filter.image': { path: '/media/logo.png' },
      'filter.text': { text: 'Hello' },
      'filter.lut': { path: '/media/look.cube' }
    }
    const filters = blocks.filter((b) => b.category === 'filter')
    expect(filters.length).toBeGreaterThanOrEqual(13)
    for (const b of filters) {
      const s = step(b, minimal[b.type] ?? {})
      expect((s.video?.length ?? 0) + (s.audio?.length ?? 0) + (s.overlay ? 1 : 0), b.type).toBeGreaterThan(0)
      // No worker and no hub path of their own.
      const p = plan(b, minimal[b.type] ?? {}, { frame: HD })
      expect(p.worker, b.type).toBeUndefined()
      expect(p.path, b.type).toBeUndefined()
    }
  })

  it('crop keeps the largest rectangle of the wanted shape, from the chosen side', () => {
    expect(step(cropFilter, { aspect: '9:16', keep: 'left' })).toEqual({
      video: ["crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)':x='(iw-ow)*0':y='(ih-oh)*0.5'"],
      reshapes: true
    })
  })

  it('sizes and places a logo in output pixels, whatever the source resolution', () => {
    const s = step(imageFilter, {
      path: 'C:\\art\\logo.png',
      widthPercent: 10,
      marginPercent: 5,
      opacityPercent: 80
    })
    expect(s.space).toBe('frame')
    expect(s.overlay).toEqual({
      input: ['-i', 'C:/art/logo.png'],
      prepare: ['scale=128:-1', 'format=rgba', 'colorchannelmixer=aa=0.8'],
      place: 'overlay=W-w-36:36:eof_action=repeat'
    })
    // The same block in front of a 1080p encoder is drawn larger: same share of the picture.
    const big = step(
      imageFilter,
      { path: '/logo.png', widthPercent: 10 },
      { width: 1920, height: 1080, fps: 60 }
    )
    expect(big.overlay?.prepare[0]).toBe('scale=192:-1')
  })

  it('draws text exactly as typed, however awkward', () => {
    const s = step(textFilter, {
      text: "It's 100% [live], a:b; c\\d",
      position: 'top-left',
      background: false
    })
    expect(s.video).toEqual([
      "drawtext=text=It\\\\\\'s 100% \\[live\\]\\, a\\\\:b\\; c\\\\\\\\d:expansion=none:fontsize=36:fontcolor=0xffffff:x=22:y=22:font=Arial"
    ])
    expect(s.needs).toEqual(['filter:drawtext'])
  })

  it('refuses text that could not be drawn on one line', () => {
    expect(textFilter.config.safeParse({ text: 'two\nlines' }).success).toBe(false)
    expect(textFilter.config.safeParse({ text: '   ' }).success).toBe(false)
    expect(textFilter.config.safeParse({ text: 'ok', color: 'red' }).success).toBe(false)
    expect(textFilter.config.safeParse({ text: 'ok', color: '#FF8800' }).success).toBe(true)
  })

  it('adds a box and a font file when asked', () => {
    const [filter] = step(textFilter, { text: 'Hi', fontFile: 'C:\\Windows\\Fonts\\arial.ttf' }).video!
    expect(filter).toContain(':box=1:boxcolor=0x000000@0.55:boxborderw=13')
    expect(filter).toContain(':fontfile=C\\\\:/Windows/Fonts/arial.ttf')
    expect(filter).toContain(':x=22:y=h-text_h-22')
  })

  it('draws a running clock using drawtext own time expansion', () => {
    const [filter] = step(clockFilter, { format: '24h', background: false }).video!
    expect(filter).toBe(
      'drawtext=text=%{localtime\\\\:%H\\\\\\\\\\\\:%M\\\\\\\\\\\\:%S}:fontsize=29:fontcolor=0xffffff:x=w-text_w-22:y=22:font=Arial'
    )
  })

  it('converts colour: a matrix change for SD and full range, tone mapping for HDR', () => {
    expect(step(colorSpaceFilter, { source: 'bt601', range: 'full' }).video).toEqual([
      'scale=in_color_matrix=bt601:out_color_matrix=bt709:in_range=pc:out_range=tv',
      'setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv'
    ])
    const hdr = step(colorSpaceFilter, { source: 'hdr10' })
    expect(hdr.video?.[0]).toContain('tin=smpte2084')
    expect(hdr.video).toContain('tonemap=tonemap=hable:desat=0')
    expect(hdr.needs).toEqual(['filter:zscale', 'filter:tonemap'])
    expect(step(colorSpaceFilter, { source: 'hlg' }).video?.[0]).toContain('tin=arib-std-b67')
  })

  it('accepts only LUT files, and names them safely', () => {
    expect(lutFilter.config.safeParse({ path: '/luts/a.cube' }).success).toBe(true)
    expect(lutFilter.config.safeParse({ path: '/luts/a.png' }).success).toBe(false)
    expect(lutFilter.config.safeParse({ path: 'a.cube' }).success).toBe(false)
    expect(step(lutFilter, { path: 'D:\\luts\\S-Log3 to 709.cube' }).video).toEqual([
      'lut3d=file=D\\\\:/luts/S-Log3 to 709.cube:interp=tetrahedral'
    ])
  })

  it('declares which fields are files, so the pre-start check finds them without block-specific code', () => {
    expect(pathFieldsOf(imageFilter.config)).toEqual([{ key: 'path', kind: 'file' }])
    expect(pathFieldsOf(textFilter.config)).toEqual([{ key: 'fontFile', kind: 'file' }])
    expect(pathFieldsOf(recordOutput.config)).toEqual([{ key: 'dir', kind: 'directory' }])
    expect(pathFieldsOf(cropFilter.config)).toEqual([])
  })
})

describe('encoder variants', () => {
  it('software H.264 is constant rate with a fixed GOP', () => {
    expect(videoEncoder('h264', 'software', 'veryfast', 4500, 60)).toEqual({
      name: 'libx264',
      args: [
        ...['-preset', 'veryfast', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k'],
        ...['-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-bf', '2']
      ]
    })
  })

  it('maps the speed setting onto each hardware encoder own scale', () => {
    const nv = videoEncoder('hevc', 'nvidia', 'veryfast', 3000, 60)
    expect(nv.name).toBe('hevc_nvenc')
    expect(nv.args.join(' ')).toBe(
      '-preset p3 -rc cbr -b:v 3000k -maxrate 3000k -bufsize 6000k -g 60 -bf 0 -forced-idr 1 -no-scenecut 1'
    )
    expect(videoEncoder('h264', 'nvidia', 'medium', 3000, 60).args.join(' ')).toContain('-preset p6')
    expect(videoEncoder('h264', 'intel', 'ultrafast', 3000, 60)).toMatchObject({ name: 'h264_qsv' })
    expect(videoEncoder('h264', 'amd', 'fast', 3000, 60).args.join(' ')).toContain(
      '-quality balanced -rc cbr'
    )
    expect(videoEncoder('hevc', 'apple', 'fast', 3000, 60).name).toBe('hevc_videotoolbox')
    expect(videoEncoder('hevc', 'software', 'fast', 3000, 60).args).toContain(
      'scenecut=0:open-gop=0:bframes=2'
    )
  })
})

describe('new inputs and outputs', () => {
  it('URL pull refuses anything but a network stream address, and a login inside the address', () => {
    const ok = (url: string) => urlInput.config.safeParse({ url }).success
    expect(ok('rtsp://192.168.1.20:554/stream1')).toBe(true)
    expect(ok('https://example.com/live/index.m3u8?token=abc')).toBe(true)
    expect(ok('rtmp://live.example.com/app/key')).toBe(true)
    expect(ok('rtsp://admin:hunter2@192.168.1.20/stream1')).toBe(false) // passwords go in the secret field
    expect(ok('file:///etc/passwd')).toBe(false)
    expect(ok('concat:/a|/b')).toBe(false)
    expect(ok('/etc/passwd')).toBe(false)
    expect(ok('-f lavfi')).toBe(false)
    expect(ok('rtsp://cam/stream extra')).toBe(false)
    expect(urlInput.config.safeParse({ url: 'rtsp://cam/s', username: 'a:b' }).success).toBe(false)
  })

  it('URL pull keeps the password out of the plan and percent-encodes it into the address', () => {
    const p = plan(urlInput, {
      url: 'rtsp://cam.local/stream1',
      username: 'operator',
      password: { $secret: 'cam_pw' }
    })
    expect(p.worker?.argv[3]).toEqual([
      'rtsp://operator:',
      { secret: 'cam_pw', encode: 'uri' },
      '@cam.local/stream1'
    ])
    expect(JSON.stringify(p)).not.toContain('hunter2')
    // An IP camera's stream goes to the hub as RTSP; nothing is repackaged that does not have to be.
    expect(flat(p.worker!.argv).slice(-5)).toEqual(['-f', 'rtsp', '-rtsp_transport', 'tcp', '<rtsp:src/n>'])
  })

  it('URL pull hands HTTP sources to the hub as MPEG-TS, paced to real time', () => {
    const argv = flat(plan(urlInput, { url: 'https://example.com/live/index.m3u8' }).worker!.argv)
    expect(argv).toContain('-re')
    expect(argv.slice(-3)).toEqual(['-f', 'mpegts', '<srt:src/n>'])
    expect(flat(plan(urlInput, { url: 'rtmp://example.com/app/key' }).worker!.argv)).not.toContain('-re')
  })

  it('UDP input binds loopback for a local unicast stream and joins the group for multicast', () => {
    const url = (config: Record<string, unknown>) => flat(plan(udpInput, config).worker!.argv)[1]
    expect(url({ port: 5000, exposure: 'local' })).toBe(
      'udp://0.0.0.0:5000?fifo_size=0&buffer_size=4194304&localaddr=127.0.0.1'
    )
    expect(url({ port: 5000 })).toBe('udp://0.0.0.0:5000?fifo_size=0&buffer_size=4194304')
    expect(url({ port: 1234, multicastGroup: '239.1.1.1', interfaceAddress: '10.0.0.5' })).toBe(
      'udp://239.1.1.1:1234?fifo_size=0&buffer_size=4194304&localaddr=10.0.0.5'
    )
    expect(udpInput.config.safeParse({ multicastGroup: '192.168.1.1' }).success).toBe(false)
    expect(udpInput.config.safeParse({ multicastGroup: '239.1.1.1?x=1' }).success).toBe(false)
  })

  it('UDP output sends MPEG-TS in Ethernet-sized packets, optionally padded to a constant rate', () => {
    const argv = flat(
      plan(udpOutput, { host: '239.1.1.1', port: 1234, ttl: 4, muxRateKbps: 8000 }).worker!.argv
    )
    expect(argv).toEqual([
      ...[
        '-analyzeduration',
        '1000000',
        '-i',
        '<srt:stage/up>',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c',
        'copy',
        '-f',
        'mpegts',
        '-muxrate',
        '8000k'
      ],
      'udp://239.1.1.1:1234?pkt_size=1316&ttl=4'
    ])
    expect(udpOutput.config.safeParse({ host: '239.1.1.1:99?x', port: 1 }).success).toBe(false)
  })

  it('RTSP output never reads the hub over RTSP, and carries its login safely', () => {
    const p = plan(rtspOutput, {
      url: 'rtsp://wall.local:8554/live/main',
      username: 'pub',
      password: { $secret: 'pw' }
    })
    const argv = flat(p.worker!.argv)
    expect(argv[argv.indexOf('-i') + 1]).toBe('<rtmp:stage/up>')
    expect(argv.at(-1)).toBe('rtsp://pub:<pw>@wall.local:8554/live/main')
    expect(rtspOutput.config.safeParse({ url: 'rtsp://u:p@host/path' }).success).toBe(false)
    expect(rtspOutput.config.safeParse({ url: 'rtsp://host' }).success).toBe(false)
  })

  it('recordings can be MKV, fragmented MP4 or TS, each safe to cut off mid-write', () => {
    const argv = (format: string) => flat(plan(recordOutput, { dir: 'D:\\rec', format }).worker!.argv)
    expect(argv('mkv').at(-1)).toBe('D:/rec/rec-%Y%m%d-%H%M%S.mkv')
    expect(argv('mp4')).toContain('movflags=+frag_keyframe+empty_moov+default_base_moof')
    expect(argv('ts').join(' ')).toContain('-segment_format mpegts')
  })

  it('test signal is encoded at the chosen format with no B-frames', () => {
    const p = plan(testPatternInput, { width: 1920, height: 1080, fps: 59.94, tone: false })
    const argv = flat(p.worker!.argv)
    expect(argv.slice(0, 10)).toEqual([
      ...['-re', '-f', 'lavfi', '-i', 'smptehdbars=s=1920x1080:r=60000/1001'],
      ...['-re', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']
    ])
    expect(argv.join(' ')).toContain('-g 120 -keyint_min 120 -sc_threshold 0 -bf 0')
    // Both channels carry the tone at its stated level, rather than an up-mix 3 dB down.
    expect(argv.join(' ')).toContain('-af pan=stereo|c0=c0|c1=c0 -c:a aac')
    expect(flat(plan(testPatternInput, { pattern: 'black' }).worker!.argv)[4]).toBe(
      'color=c=black:s=1280x720:r=30'
    )
    expect(p.worker?.needs).toEqual(['encoder:libx264', 'encoder:aac'])
  })
})
