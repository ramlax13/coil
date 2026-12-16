import { z } from 'zod'
import type { Arg } from '@coil/schema'
import { defineBlock } from './define'
import { AUDIO_SAMPLE_RATE, publishToHub } from './fields'

const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')

/**
 * The name of a camera, capture card or audio input as the system lists it. It ends up inside
 * `video=<name>:audio=<name>`, where a colon would end the name and a quote would be taken literally,
 * so neither is accepted. (A device that has one can be given by its alternative name.)
 */
const deviceName = z
  .string()
  .trim()
  .min(1, 'Required')
  .max(200)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^":\u0000-\u001f\u007f]+$/, 'Must not contain " or :')

const bitrate = z.number().int().min(500).max(50000).default(6000).meta({
  title: 'Video bitrate (kbps)',
  description:
    'What this input sends into the pipeline. An Encoder after it sets what viewers get; without one, this is it'
})

// These inputs make the stream themselves, from raw pictures. Fast and with no B-frames, so a camera
// or a screen adds as little delay as it can; a keyframe every two seconds whatever the frame rate.
const encodeVideo = (kbps: number): Arg[] => [
  ...['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p'],
  ...['-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`],
  ...['-force_key_frames', 'expr:gte(t,n_forced*2)', '-sc_threshold', '0', '-bf', '0']
]
const encodeAudio: Arg[] = ['-c:a', 'aac', '-b:a', '160k', '-ar', String(AUDIO_SAMPLE_RATE), '-ac', '2']

/** Silence at real-time pace, for a source with no sound: every stream in the hub carries an audio track. */
const silence: Arg[] = ['-re', '-f', 'lavfi', '-i', `anullsrc=r=${AUDIO_SAMPLE_RATE}:cl=stereo`]

const SIZES = ['auto', '1280x720', '1920x1080', '2560x1440', '3840x2160'] as const
const RATES = ['auto', 24, 25, 30, 50, 60] as const

/**
 * A camera, capture card or other video device on this computer, with an audio input beside it.
 *
 * Windows only for now: it uses DirectShow, which is how ffmpeg reaches such devices there. On
 * another system the pre-start check says so.
 */
export const captureInput = defineBlock({
  type: 'input.capture',
  category: 'input',
  ui: {
    label: 'Camera / capture device',
    description: 'A webcam, capture card or virtual camera on this computer, with a microphone or line input',
    icon: '🎥',
    summary: (c) => text(c.video) || 'No device chosen'
  },
  config: z.object({
    video: deviceName.meta({ title: 'Camera or capture device', format: 'video-device' }),
    audio: deviceName.optional().meta({
      title: 'Microphone or audio input',
      description: 'Leave empty to send silence',
      format: 'audio-device'
    }),
    size: z
      .enum(SIZES)
      .default('auto')
      .meta({
        title: 'Capture size',
        description: 'A size the device does not offer makes it fail to start',
        labels: { auto: "The device's own choice" }
      }),
    fps: z
      .literal(RATES)
      .default('auto')
      .meta({ title: 'Capture frame rate', labels: { auto: "The device's own choice" } }),
    videoBitrateKbps: bitrate
  }),
  plan(config, ctx) {
    const device = `video=${config.video}${config.audio ? `:audio=${config.audio}` : ''}`
    return {
      path: { alwaysAvailable: ctx.settings.keepAliveOnSourceLoss },
      worker: {
        label: `Capture ${config.video}`,
        argv: [
          // A generous buffer: a camera delivers whether or not the encoder is keeping up this instant.
          ...['-f', 'dshow', '-rtbufsize', '256M'],
          ...(config.size === 'auto' ? [] : ['-video_size', config.size]),
          ...(config.fps === 'auto' ? [] : ['-framerate', String(config.fps)]),
          ...['-i', device],
          ...(config.audio ? [] : [...silence, '-map', '0:v:0', '-map', '1:a:0']),
          ...encodeVideo(config.videoBitrateKbps),
          ...encodeAudio,
          ...publishToHub(ctx.hub(ctx.self, 'rtsp', 'publish'))
        ],
        restart: 'always',
        needs: ['device:dshow', 'encoder:libx264', 'encoder:aac']
      }
    }
  }
})

const HEIGHTS = [720, 1080, 1440, 2160] as const

/**
 * The screen of this computer, or one window, as a source.
 *
 * Windows only for now (ffmpeg's GDI grabber). The newer Desktop Duplication grabber costs less CPU
 * but returned no pictures at all in the session this was built in, so the one that works is used.
 */
export const screenInput = defineBlock({
  type: 'input.screen',
  category: 'input',
  ui: {
    label: 'Screen capture',
    description: 'Show this computer’s screen, part of it, or one window',
    icon: '🖥️',
    summary: (c) =>
      text(c.windowTitle)
        ? `Window: ${text(c.windowTitle)}`
        : c.width && c.height
          ? `${text(c.width)}×${text(c.height)} at ${text(c.left ?? 0)}, ${text(c.top ?? 0)}`
          : 'The whole screen'
  },
  config: z.object({
    windowTitle: z
      .string()
      .trim()
      .min(1)
      .max(200)
      // eslint-disable-next-line no-control-regex
      .regex(/^[^\u0000-\u001f\u007f]+$/, 'Must be a single line')
      .optional()
      .meta({
        title: 'Window title',
        description: 'Capture one window, by its exact title. Leave empty to capture the screen'
      }),
    left: z.number().int().min(-32768).max(32767).optional().meta({
      title: 'Area: left edge',
      description:
        'With top, width and height, captures part of the screen. Leave all four empty for everything'
    }),
    top: z.number().int().min(-32768).max(32767).optional().meta({ title: 'Area: top edge' }),
    width: z.number().int().min(16).max(16384).optional().meta({ title: 'Area: width' }),
    height: z.number().int().min(16).max(16384).optional().meta({ title: 'Area: height' }),
    fps: z.literal([5, 10, 15, 24, 25, 30, 50, 60]).default(30).meta({ title: 'Frame rate' }),
    cursor: z.boolean().default(true).meta({ title: 'Show the mouse pointer' }),
    maxHeight: z
      .literal(HEIGHTS)
      .default(1080)
      .meta({
        title: 'Shrink to at most',
        description:
          'A large screen is scaled down to this height before it is encoded; a smaller one is left alone',
        labels: Object.fromEntries(HEIGHTS.map((h) => [h, `${h} lines`]))
      }),
    audio: deviceName.optional().meta({
      title: 'Audio input',
      description:
        'A microphone, or a loopback device that carries what the computer is playing. Leave empty to send silence',
      format: 'audio-device'
    }),
    videoBitrateKbps: bitrate
  }),
  plan(config, ctx) {
    const area =
      config.width !== undefined && config.height !== undefined && !config.windowTitle
        ? [
            ...['-offset_x', String(config.left ?? 0), '-offset_y', String(config.top ?? 0)],
            ...['-video_size', `${config.width}x${config.height}`]
          ]
        : []
    return {
      path: { alwaysAvailable: ctx.settings.keepAliveOnSourceLoss },
      worker: {
        label: config.windowTitle ? `Window ${config.windowTitle}` : 'Screen capture',
        argv: [
          ...['-f', 'gdigrab', '-framerate', String(config.fps), '-draw_mouse', config.cursor ? '1' : '0'],
          ...area,
          ...['-i', config.windowTitle ? `title=${config.windowTitle}` : 'desktop'],
          ...(config.audio ? ['-f', 'dshow', '-i', `audio=${config.audio}`] : silence),
          ...['-map', '0:v:0', '-map', '1:a:0'],
          // The grabber stamps pictures with the time of day and the sound starts from nothing; both
          // are set to start at zero so they can be put in one stream. Then: shrunk only if taller
          // than asked (a picture that already fits is not resampled), and trimmed to even sides,
          // which the encoder needs and a screen area need not have.
          ...[
            '-vf',
            `setpts=PTS-STARTPTS,scale='if(gt(ih,${config.maxHeight}),-2,iw)':'min(ih,${config.maxHeight})',crop=trunc(iw/2)*2:trunc(ih/2)*2`
          ],
          ...['-af', 'asetpts=PTS-STARTPTS'],
          ...encodeVideo(config.videoBitrateKbps),
          ...encodeAudio,
          ...publishToHub(ctx.hub(ctx.self, 'rtsp', 'publish'))
        ],
        restart: 'always',
        needs: ['device:gdigrab', ...(config.audio ? ['device:dshow'] : []), 'encoder:libx264', 'encoder:aac']
      },
      ...((config.width === undefined) !== (config.height === undefined)
        ? {
            diagnostics: [
              {
                severity: 'warning' as const,
                code: 'screen.areaIncomplete',
                field: config.width === undefined ? 'width' : 'height',
                message:
                  'An area needs both a width and a height. Until both are set the whole screen is captured.'
              }
            ]
          }
        : {})
    }
  }
})
