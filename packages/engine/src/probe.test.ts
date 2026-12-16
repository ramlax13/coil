import { describe, expect, it } from 'vitest'
import { blocks, getBlock } from '@coil/blocks'
import { displayArgv } from './plan/resolve'
import { ffprobeBeside, parseProbe, probeArgs } from './probe'

const probeOf = (type: string, config: Record<string, unknown>) => {
  const block = getBlock(type)!
  return block.probe!(block.config.parse(config))
}

describe('what a source is asked', () => {
  it('is built by the block from its settings, like the command that will read it', () => {
    expect(probeOf('input.file', { path: 'C:\\media\\show.mkv' })).toEqual({
      input: ['-i', 'C:\\media\\show.mkv']
    })
    const camera = probeOf('input.url', {
      url: 'rtsp://cam.local/1',
      username: 'admin',
      password: { $secret: 'cam' }
    })
    // Same transport and login as the worker, and the password is a reference here too.
    expect(displayArgv(camera.input)).toEqual([
      '-rtsp_transport',
      'tcp',
      '-i',
      'rtsp://admin:***@cam.local/1'
    ])
    expect(displayArgv(probeOf('input.url', { url: 'https://example.com/live.m3u8' }).input)).toEqual([
      '-rw_timeout',
      '5000000',
      '-i',
      'https://example.com/live.m3u8'
    ])
  })

  it('marks sources that serve one reader at a time', () => {
    expect(probeOf('input.udp', { port: 5000 }).exclusive).toBe(true)
    expect(probeOf('input.srtCaller', { host: 'example.com', port: 9000 }).exclusive).toBe(true)
    expect(probeOf('input.file', { path: '/a.mp4' }).exclusive).toBeUndefined()
  })

  it('is offered by exactly the inputs that fetch a source themselves', () => {
    expect(
      blocks
        .filter((b) => Object.hasOwn(b, 'probe'))
        .map((b) => b.type)
        .sort()
    ).toEqual(['input.file', 'input.srtCaller', 'input.udp', 'input.url'])
  })

  it('asks ffprobe for the stream list as JSON, with the source last', () => {
    const args = probeArgs(['-i', 'a.mkv'])
    expect(args.slice(-2)).toEqual(['-i', 'a.mkv'])
    expect(args).toContain('json')
    expect(ffprobeBeside('C:\\tools\\ffmpeg.exe')).toBe('C:\\tools\\ffprobe.exe')
    expect(ffprobeBeside('/usr/bin/ffmpeg')).toBe('/usr/bin/ffprobe')
  })
})

describe('parseProbe', () => {
  const stream = (s: Record<string, unknown>) => s
  const json = JSON.stringify({
    streams: [
      stream({
        codec_type: 'video',
        codec_name: 'h264',
        width: 1920,
        height: 1080,
        avg_frame_rate: '30000/1001'
      }),
      stream({
        id: '0x101',
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 2,
        channel_layout: 'stereo',
        sample_rate: '48000',
        tags: { language: 'eng', title: 'Programme' }
      }),
      stream({
        id: '0x102',
        codec_type: 'audio',
        codec_name: 'ac3',
        channels: 6,
        channel_layout: '5.1(side)',
        sample_rate: '48000',
        tags: { LANGUAGE: 'SPA' }
      }),
      stream({ codec_type: 'audio', codec_name: 'mp2', channels: 1, tags: { language: 'und' } }),
      stream({ codec_type: 'subtitle', codec_name: 'dvb_subtitle', tags: { language: 'eng' } }),
      stream({ codec_type: 'data', codec_name: 'scte_35' })
    ]
  })

  it('lists the audio tracks by the position an input counts them in', () => {
    expect(parseProbe(json)).toEqual({
      video: { codec: 'h264', width: 1920, height: 1080, fps: 29.97 },
      audio: [
        {
          position: 1,
          codec: 'aac',
          channels: 2,
          layout: 'stereo',
          sampleRate: 48000,
          language: 'eng',
          title: 'Programme',
          pid: 257
        },
        {
          position: 2,
          codec: 'ac3',
          channels: 6,
          layout: '5.1(side)',
          sampleRate: 48000,
          language: 'spa',
          pid: 258
        },
        // "und" means no language was given, so there is none to pick by.
        { position: 3, codec: 'mp2', channels: 1 }
      ],
      subtitles: [{ codec: 'dvb_subtitle', language: 'eng' }]
    })
  })

  it('notices closed captions, which are not a track but ride inside the pictures', () => {
    const video = {
      codec_type: 'video',
      codec_name: 'h264',
      width: 1280,
      height: 720,
      avg_frame_rate: '30/1'
    }
    const withCaptions = JSON.stringify({
      streams: [video],
      frames: [
        { stream_index: 0 },
        { stream_index: 0, side_data_list: [{ side_data_type: 'ATSC A53 Part 4 Closed Captions' }] }
      ]
    })
    expect(parseProbe(withCaptions).video).toEqual({
      codec: 'h264',
      width: 1280,
      height: 720,
      fps: 30,
      closedCaptions: true
    })
    const without = JSON.stringify({
      streams: [video],
      frames: [
        {
          stream_index: 0,
          side_data_list: [{ side_data_type: 'H.26[45] User Data Unregistered SEI message' }]
        }
      ]
    })
    expect(parseProbe(without).video?.closedCaptions).toBeUndefined()
    // The first pictures are read to find out, and no more than about a second of them.
    const args = probeArgs(['-i', 'a.ts'])
    expect(args[args.indexOf('-read_intervals') + 1]).toBe('%+#90')
  })

  it('makes nothing of output that is not a stream list', () => {
    expect(parseProbe('')).toEqual({ audio: [], subtitles: [] })
    expect(parseProbe('{"streams": 5}')).toEqual({ audio: [], subtitles: [] })
    expect(parseProbe('{"streams":[{"codec_type":"audio"}]}').audio).toEqual([
      { position: 1, codec: 'unknown' }
    ])
  })
})
