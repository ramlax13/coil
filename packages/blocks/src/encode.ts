import { z } from 'zod'
import type { VideoCodec } from '@coil/schema'
import { programAudio } from './audio-clock'
import { defineBlock } from './define'
import {
  absolutePath,
  AUDIO_SAMPLE_RATE,
  displayText,
  even,
  fpsRational,
  frameRate,
  gopFrames,
  publishToHub
} from './fields'
import { buildGraph } from './graph'

export { AUDIO_SAMPLE_RATE }

/** What the fallback slate says unless the user writes something else. */
export const DEFAULT_SLATE_TEXT = 'BE RIGHT BACK'

const SPEEDS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'] as const
type Speed = (typeof SPEEDS)[number]
const HARDWARE = ['software', 'nvidia', 'intel', 'amd', 'apple'] as const
type Hardware = (typeof HARDWARE)[number]

const HARDWARE_LABELS: Record<Hardware, string> = {
  software: 'Software (CPU)',
  nvidia: 'NVIDIA GPU (NVENC)',
  intel: 'Intel GPU (Quick Sync)',
  amd: 'AMD GPU (AMF)',
  apple: 'Apple (VideoToolbox)'
}
const CODEC_LABELS: Record<VideoCodec, string> = { h264: 'H.264 (AVC)', hevc: 'H.265 (HEVC)' }

// The speed setting is named after x264's presets; each hardware encoder has its own scale.
const NVENC_PRESET: Record<Speed, string> = {
  ultrafast: 'p1',
  superfast: 'p2',
  veryfast: 'p3',
  faster: 'p4',
  fast: 'p5',
  medium: 'p6'
}
const QSV_PRESET: Record<Speed, string> = {
  ultrafast: 'veryfast',
  superfast: 'veryfast',
  veryfast: 'veryfast',
  faster: 'faster',
  fast: 'fast',
  medium: 'medium'
}
const AMF_QUALITY: Record<Speed, string> = {
  ultrafast: 'speed',
  superfast: 'speed',
  veryfast: 'speed',
  faster: 'balanced',
  fast: 'balanced',
  medium: 'quality'
}

interface VideoEncoder {
  /** ffmpeg encoder name. */
  name: string
  args: string[]
}

/**
 * Encoder arguments for a constant-rate live stream with a fixed keyframe interval. Platforms want
 * a steady rate rather than VBR spikes, and a keyframe exactly where the segmenter expects one, so
 * every variant turns scene-cut keyframes off.
 */
export function videoEncoder(
  codec: VideoCodec,
  hardware: Hardware,
  speed: Speed,
  kbps: number,
  gop: number
): VideoEncoder {
  const rate = ['-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`]
  const g = String(gop)
  switch (hardware) {
    case 'software':
      return codec === 'h264'
        ? {
            name: 'libx264',
            args: ['-preset', speed, ...rate, '-g', g, '-keyint_min', g, '-sc_threshold', '0', '-bf', '2']
          }
        : {
            name: 'libx265',
            args: [
              ...['-preset', speed, ...rate, '-g', g, '-keyint_min', g],
              ...['-x265-params', 'scenecut=0:open-gop=0:bframes=2'],
              // Closed captions ride in the video. libx264 and the NVIDIA encoders pass them on by
              // default; libx265 drops them unless told to (measured: design §14.9).
              ...['-a53cc', '1']
            ]
          }
    case 'nvidia':
      return {
        name: `${codec}_nvenc`,
        // B-frames for H.264 only: HEVC B-frames need a newer GPU than HEVC encoding itself does.
        args: [
          ...['-preset', NVENC_PRESET[speed], '-rc', 'cbr', ...rate, '-g', g],
          ...['-bf', codec === 'h264' ? '2' : '0', '-forced-idr', '1', '-no-scenecut', '1']
        ]
      }
    case 'intel':
      return {
        name: `${codec}_qsv`,
        args: ['-preset', QSV_PRESET[speed], ...rate, '-g', g, '-bf', codec === 'h264' ? '2' : '0']
      }
    case 'amd':
      return {
        name: `${codec}_amf`,
        args: ['-usage', 'transcoding', '-quality', AMF_QUALITY[speed], '-rc', 'cbr', ...rate, '-g', g]
      }
    case 'apple':
      return { name: `${codec}_videotoolbox`, args: ['-realtime', '1', ...rate, '-g', g] }
  }
}

const FIT_LABELS = {
  letterbox: 'Add bars (show the whole picture)',
  crop: 'Fill and crop the edges',
  stretch: 'Stretch to fit'
} as const

function fitFilters(fit: keyof typeof FIT_LABELS, w: number, h: number): string[] {
  switch (fit) {
    case 'letterbox':
      return [
        `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
        `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`,
        'setsar=1'
      ]
    case 'crop':
      return [`scale=${w}:${h}:force_original_aspect_ratio=increase`, `crop=${w}:${h}`, 'setsar=1']
    case 'stretch':
      return [`scale=${w}:${h}`, 'setsar=1']
  }
}

/**
 * The live encoder: converts resolution, frame rate, codec and bitrate, and runs every filter
 * block connected in front of it in the same process (one decode, one encode).
 *
 * Its output format is fixed and fully specified (resolution, frame rate, GOP, pixel format,
 * audio rate) so that nothing downstream ever sees a format change: not when the source
 * switches resolution, not when the fallback slate is playing, not across a restart.
 */
export const encodeBlock = defineBlock({
  type: 'process.encode',
  category: 'process',
  ui: {
    label: 'Encoder',
    description: 'Convert resolution, frame rate, codec and bitrate. Needed after any picture or sound block',
    icon: '⚡',
    presets: [
      { label: '1080p60', config: { width: 1920, height: 1080, fps: 60, videoBitrateKbps: 6000 } },
      { label: '1080p30', config: { width: 1920, height: 1080, fps: 30, videoBitrateKbps: 4500 } },
      { label: '720p60', config: { width: 1280, height: 720, fps: 60, videoBitrateKbps: 4500 } },
      { label: '720p30', config: { width: 1280, height: 720, fps: 30, videoBitrateKbps: 3000 } },
      {
        label: 'Vertical 1080×1920',
        config: { width: 1080, height: 1920, fps: 30, videoBitrateKbps: 4500, fit: 'crop' }
      }
    ],
    summary: (c) => {
      const num = (v: unknown) => (typeof v === 'number' ? String(v) : '?')
      const extra = [
        c.videoCodec === 'hevc' ? 'H.265' : '',
        typeof c.hardware === 'string' && c.hardware !== 'software' ? 'GPU' : ''
      ].filter(Boolean)
      return [
        `${num(c.width)}×${num(c.height)}`,
        `${num(c.fps)} fps`,
        `${num(c.videoBitrateKbps)} kbps`,
        ...extra
      ].join(' · ')
    }
  },
  config: z.object({
    width: even(z.number().int().min(160).max(3840)).default(1280).meta({ title: 'Width' }),
    height: even(z.number().int().min(90).max(2160)).default(720).meta({ title: 'Height' }),
    fit: z.enum(['letterbox', 'crop', 'stretch']).default('letterbox').meta({
      title: 'If the source is a different shape',
      labels: FIT_LABELS
    }),
    fps: frameRate.default(30).meta({ title: 'Frame rate' }),
    frameRateConversion: z
      .enum(['drop', 'blend'])
      .default('drop')
      .meta({
        title: 'Frame rate conversion',
        description: 'How frames are made when the source runs at a different rate',
        labels: { drop: 'Repeat or drop frames (sharp)', blend: 'Blend neighbouring frames (smooth)' }
      }),
    videoCodec: z.enum(['h264', 'hevc']).default('h264').meta({
      title: 'Video codec',
      description:
        'H.264 plays everywhere. H.265 needs about half the bitrate, but not every platform takes it',
      labels: CODEC_LABELS
    }),
    hardware: z.enum(HARDWARE).default('software').meta({
      title: 'Encode with',
      description: 'A GPU encoder frees the CPU. It is tested before the pipeline starts',
      labels: HARDWARE_LABELS
    }),
    videoBitrateKbps: z
      .number()
      .int()
      .min(200)
      .max(50000)
      .default(4500)
      .meta({ title: 'Video bitrate (kbps)' }),
    preset: z.enum(SPEEDS).default('veryfast').meta({
      title: 'Speed preset',
      description: 'Faster presets use less CPU or GPU at slightly lower quality'
    }),
    keyframeIntervalSec: z.number().int().min(1).max(10).default(2).meta({
      title: 'Keyframe interval (s)',
      description: 'Streaming platforms expect 2 seconds'
    }),
    audioBitrateKbps: z.literal([96, 128, 160, 192, 256, 320]).default(160).meta({
      title: 'Audio bitrate (kbps)'
    }),
    slateText: displayText.max(60).default(DEFAULT_SLATE_TEXT).meta({
      title: 'Fallback text',
      description: 'Shown to viewers while the source is away or this encoder restarts'
    }),
    slateImage: absolutePath.optional().meta({
      title: 'Fallback picture',
      description: 'A picture to show instead of the text, such as a "starting soon" card. PNG or JPEG',
      format: 'file'
    }),
    slateBeforeStart: z.boolean().default(false).meta({
      title: 'Send the fallback before the source arrives',
      description:
        'Outputs go live as soon as the pipeline starts and show the fallback until the source connects. Off: they wait for the source'
    })
  }),
  plan(config, ctx) {
    const { width: w, height: h, fps, videoBitrateKbps: vb, videoCodec: codec, hardware } = config
    const encoder = videoEncoder(
      codec,
      hardware,
      config.preset,
      vb,
      gopFrames(fps, config.keyframeIntervalSec)
    )
    const rate = fpsRational(fps)
    // Every audio track that arrives is encoded and passed on, each with the same settings and the
    // same sound blocks. Choosing among tracks is for inputs and outputs.
    const tracks = ctx.upstreamAudioTracks
    const several = tracks > 1 ? { audioTracks: tracks } : {}
    // The standard slate is left unnamed in the plan, so a pipeline that does not customise it
    // compiles exactly as before.
    const custom = config.slateImage
      ? { image: config.slateImage.replace(/\\/g, '/') }
      : config.slateText !== DEFAULT_SLATE_TEXT
        ? { text: config.slateText }
        : {}
    const graph = buildGraph(
      ctx.filters({ width: w, height: h, fps }),
      {
        fit: fitFilters(config.fit, w, h),
        rate: config.frameRateConversion === 'blend' ? `framerate=fps=${rate}` : `fps=${rate}`,
        finish: ['format=yuv420p']
      },
      programAudio,
      tracks
    )
    const variant = [
      codec === 'hevc' ? 'H.265' : '',
      hardware === 'software' ? '' : HARDWARE_LABELS[hardware].replace(/ \(.*/, '')
    ].filter(Boolean)
    // The fallback slate is always rendered in software, so that encoder is needed either way.
    const softwareEncoder = codec === 'h264' ? 'libx264' : 'libx265'
    return {
      // Always available: if this encoder restarts, its outputs stay connected and show the slate.
      path: {
        alwaysAvailable: true,
        ...several,
        ...(config.slateBeforeStart ? { preRoll: true } : {}),
        slate: {
          width: w,
          height: h,
          fps,
          sampleRate: AUDIO_SAMPLE_RATE,
          videoCodec: codec,
          ...several,
          ...custom
        }
      },
      worker: {
        label: [
          `Encode ${w}x${h}@${fps} ${vb}k`,
          ...variant,
          ...(tracks > 1 ? [`${tracks} audio`] : [])
        ].join(' '),
        argv: [
          // TS audio can arrive in groups well after the corresponding video.
          // Read their common timestamps over local SRT. The other inputs retain
          // wall time to absorb buffered media on a direct RTMP reconnect.
          ...(ctx.contributionClock
            ? ['-analyzeduration', '1000000', '-i', [ctx.hub(ctx.upstream, 'srt', 'read')]]
            : [
                '-use_wallclock_as_timestamps',
                '1',
                '-rtsp_transport',
                'tcp',
                '-i',
                [ctx.hub(ctx.upstream, 'rtsp', 'read')]
              ]),
          ...graph.inputs,
          ...graph.video,
          '-c:v',
          encoder.name,
          ...encoder.args,
          ...graph.audio,
          '-c:a',
          'aac',
          '-b:a',
          `${config.audioBitrateKbps}k`,
          '-ar',
          String(AUDIO_SAMPLE_RATE),
          '-ac',
          '2',
          // Keep publishing over TCP so the hub can switch immediately to its
          // matching slate if this process dies. Flush media at the stage boundary.
          ...(ctx.contributionClock
            ? ['-muxdelay', '0', '-flush_packets', '1', '-avoid_negative_ts', 'make_zero']
            : []),
          ...publishToHub(ctx.hub(ctx.self, 'rtsp', 'publish'))
        ],
        restart: 'always',
        needs: [
          `encoder:${softwareEncoder}`,
          'encoder:aac',
          ...(hardware === 'software' ? [] : [`hardware:${encoder.name}`]),
          ...(ctx.contributionClock ? ['protocol:srt'] : []),
          'filter:asetpts',
          'filter:aresample',
          ...graph.needs
        ]
      }
    }
  }
})
