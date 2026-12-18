import { z } from 'zod'
import type { Arg, SecretRef } from '@coil/schema'
import type { BlockPlan, FileMedia } from './define'
import { SecretRefSchema } from '@coil/schema'
import { defineBlock } from './define'
import {
  absolutePath,
  AUDIO_SAMPLE_RATE,
  audioTrackCount,
  copyAv,
  even,
  exposure,
  fpsRational,
  frameRate,
  gopFrames,
  host,
  parseSourceTracks,
  port,
  publishToHub,
  RW_TIMEOUT,
  sourceAudioTracks,
  sourceTrackCount,
  srtCallerUrl,
  urlUsername,
  urlWithLogin
} from './fields'

const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')

function fileAudio(media: FileMedia | undefined, tracks: string, allowSilentVideo: boolean) {
  const diagnostics: NonNullable<BlockPlan['diagnostics']> = []
  if (!media) return { diagnostics, args: copyAv(tracks), silence: false }
  if (!media.audio.length && tracks === '1') {
    diagnostics.push({
      severity: allowSilentVideo ? 'warning' : 'error',
      code: allowSilentVideo ? 'file.silentStereo' : 'file.noAudio',
      field: 'allowSilentVideo',
      message: allowSilentVideo
        ? 'This file has no audio. Coil will supply silent stereo at 48 kHz.'
        : 'This file has no audio. Choose a file with sound or enable silent stereo for video-only files.'
    })
    const args: Arg[] = [
      '-re',
      '-f',
      'lavfi',
      '-i',
      `anullsrc=r=${AUDIO_SAMPLE_RATE}:cl=stereo`,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      // The generated sound is infinite. A non-looping file still ends with its video.
      '-shortest'
    ]
    return { diagnostics, args, silence: true }
  }
  // A language selector can match several streams. The downstream slate and output
  // maps are built for exactly one stream per pick, in the requested order.
  const positions: number[] = []
  for (const pick of parseSourceTracks(tracks)) {
    const matches = media.audio.flatMap((a, i) =>
      ('index' in pick ? pick.index === i + 1 : a.language === pick.language) ? [i + 1] : []
    )
    if (matches.length !== 1) {
      const label = 'index' in pick ? String(pick.index) : pick.language
      diagnostics.push({
        severity: 'error',
        code: matches.length ? 'file.ambiguousTrack' : 'file.missingTrack',
        field: 'audioTracks',
        message: matches.length
          ? `Several audio tracks match ${label}. Choose a track by number.`
          : `This file has no audio track matching ${label}. Detect tracks and check the selection.`
      })
    } else positions.push(matches[0]!)
  }
  return { diagnostics, args: copyAv(positions.join(',') || tracks), silence: false }
}

export const fileInput = defineBlock({
  type: 'input.file',
  category: 'input',
  ui: { label: 'File', description: 'Play a video file as if it were live', icon: '📁' },
  config: z.object({
    path: absolutePath.meta({ title: 'Video file', format: 'file' }),
    loop: z.boolean().default(true).meta({ title: 'Loop' }),
    audioTracks: sourceAudioTracks,
    allowSilentVideo: z.boolean().default(false).meta({
      title: 'Supply silent stereo for video-only files',
      description: 'Keep the default track selection. Files with sound still use their own audio.'
    })
  }),
  plan(config, ctx) {
    const media = ctx.files?.get(config.path)
    const audio = fileAudio(media, config.audioTracks, config.allowSilentVideo)
    // AAC inside a transport stream may have no global headers for an RTSP announcement.
    // Preserve it as MPEG-TS on the local SRT hop, just as for a UDP or SRT input.
    const ts = media?.transportStream
    const publish: Arg[] = ts
      ? ['-f', 'mpegts', [ctx.hub(ctx.self, 'srt', 'publish')]]
      : publishToHub(ctx.hub(ctx.self, 'rtsp', 'publish'))
    const needs = [
      ...(ts ? ['protocol:srt'] : []),
      ...(audio.silence ? ['filter:anullsrc', 'encoder:aac'] : [])
    ]
    return {
      diagnostics: audio.diagnostics,
      // No fallback slate on the source itself: a file has no "disconnected" state worth papering over.
      path: { alwaysAvailable: false, ...sourceTrackCount(config.audioTracks) },
      worker: {
        label: 'File source',
        argv: [
          ...(config.loop ? ['-stream_loop', '-1'] : []),
          '-re',
          '-i',
          config.path,
          ...audio.args,
          ...publish
        ],
        ...(needs.length ? { needs } : {}),
        restart: config.loop ? 'always' : 'never'
      }
    }
  },
  probe: (config) => ({ input: ['-i', config.path] })
})

export const rtmpListenInput = defineBlock({
  type: 'input.rtmpListen',
  category: 'input',
  ui: {
    label: 'RTMP ingest',
    description: 'Receive a stream from OBS or another encoder over RTMP',
    icon: '📡'
  },
  config: z.object({
    port: port.default(1935).meta({ title: 'Port' }),
    exposure: exposure.default('local'),
    streamKey: SecretRefSchema.meta({
      title: 'Stream key',
      description: 'The encoder must present this key to publish'
    }),
    audioTrackCount: audioTrackCount.meta({
      title: 'Audio tracks sent',
      description:
        'How many audio tracks the encoder sends. Everything after this block is set up for that many'
    })
  }),
  plan(config, ctx) {
    return {
      path: {
        alwaysAvailable: ctx.settings.keepAliveOnSourceLoss,
        ...(config.audioTrackCount > 1 ? { audioTracks: config.audioTrackCount } : {}),
        ingest: { protocol: 'rtmp', exposure: config.exposure, port: config.port, key: config.streamKey }
      }
    }
  }
})

export const srtListenInput = defineBlock({
  type: 'input.srtListen',
  category: 'input',
  ui: {
    label: 'SRT ingest',
    description: 'Receive a stream from an encoder that calls in over SRT',
    icon: '🔗'
  },
  config: z.object({
    port: port.default(8890).meta({ title: 'Port (UDP)' }),
    exposure: exposure.default('local'),
    streamKey: SecretRefSchema.meta({
      title: 'Stream key',
      description: 'The encoder must present this key to publish'
    }),
    audioTrackCount: audioTrackCount.meta({
      title: 'Audio tracks sent',
      description:
        'How many audio tracks the encoder sends. Everything after this block is set up for that many'
    })
  }),
  plan(config, ctx) {
    return {
      path: {
        alwaysAvailable: ctx.settings.keepAliveOnSourceLoss,
        ...(config.audioTrackCount > 1 ? { audioTracks: config.audioTrackCount } : {}),
        ingest: { protocol: 'srt', exposure: config.exposure, port: config.port, key: config.streamKey }
      }
    }
  }
})

export const srtCallerInput = defineBlock({
  type: 'input.srtCaller',
  category: 'input',
  ui: { label: 'SRT pull', description: 'Call out to an SRT listener and pull its stream', icon: '🛰️' },
  config: z.object({
    host: host.meta({ title: 'Host' }),
    port: port.meta({ title: 'Port' }),
    latencyMs: z.number().int().min(20).max(8000).default(200).meta({ title: 'Latency (ms)' }),
    streamId: z.string().max(512).optional().meta({ title: 'Stream ID' }),
    passphrase: SecretRefSchema.optional().meta({ title: 'Passphrase' }),
    audioTracks: sourceAudioTracks
  }),
  plan(config, ctx) {
    return {
      path: { alwaysAvailable: ctx.settings.keepAliveOnSourceLoss, ...sourceTrackCount(config.audioTracks) },
      worker: {
        label: 'SRT pull',
        // SRT carries MPEG-TS, so hand it to the hub as MPEG-TS over SRT, untouched. (Going through
        // RTSP like other sources fails for the usual case: AAC in MPEG-TS has no global header, and
        // ffmpeg's RTSP muxer cannot write the stream without one.)
        argv: [
          '-i',
          srtCallerUrl(config),
          ...copyAv(config.audioTracks),
          '-f',
          'mpegts',
          [ctx.hub(ctx.self, 'srt', 'publish')]
        ],
        restart: 'always',
        needs: ['protocol:srt']
      }
    }
  },
  // An SRT listener usually takes one caller at a time.
  probe: (config) => ({ input: ['-i', srtCallerUrl(config)], exclusive: true })
})

/** How ffmpeg is told to open a pull address: RTSP over TCP, everything else with a read timeout. */
const pullInput = (url: string, username?: string, password?: SecretRef): Arg[] => {
  const source = urlWithLogin(url, username, password)
  return url.startsWith('rtsp') ? ['-rtsp_transport', 'tcp', '-i', source] : [...RW_TIMEOUT, '-i', source]
}

const PULL_URL = /^(rtmps?|rtsps?|https?):\/\/[^\s/@]+(\/\S*)?$/

export const urlInput = defineBlock({
  type: 'input.url',
  category: 'input',
  ui: {
    label: 'Pull from URL',
    description: 'Fetch a stream from an IP camera (RTSP), an RTMP server, or an HLS or HTTP address',
    icon: '🌍',
    summary: (c) => text(c.url).replace(/^[a-z]+:\/\//, '') || 'No address set'
  },
  config: z.object({
    url: z
      .string()
      .trim()
      .regex(
        PULL_URL,
        'Must start with rtsp://, rtmp://, http:// or https:// and hold no user name or password'
      )
      .meta({
        title: 'Address',
        description: 'For example rtsp://192.168.1.20/stream1 or https://example.com/live/index.m3u8'
      }),
    username: urlUsername.optional().meta({ title: 'User name' }),
    password: SecretRefSchema.optional().meta({ title: 'Password' }),
    audioTracks: sourceAudioTracks
  }),
  plan(config, ctx) {
    const copy = copyAv(config.audioTracks)
    const scheme = config.url.slice(0, config.url.indexOf(':'))
    const input = pullInput(config.url, config.username, config.password)
    let argv: Arg[]
    let needs: string[]
    if (scheme.startsWith('rtsp')) {
      argv = [...input, ...copy, ...publishToHub(ctx.hub(ctx.self, 'rtsp', 'publish'))]
      needs = []
    } else if (scheme.startsWith('rtmp')) {
      argv = [...input, ...copy, ...publishToHub(ctx.hub(ctx.self, 'rtsp', 'publish'))]
      needs = ['protocol:rtmp']
    } else {
      // HTTP is HLS or a file, both usually MPEG-TS underneath: hand it on as MPEG-TS over SRT, for the
      // same reason as an SRT pull. `-re` paces a file to real time and lets a live playlist run free.
      argv = ['-re', ...input, ...copy, '-f', 'mpegts', [ctx.hub(ctx.self, 'srt', 'publish')]]
      needs = ['protocol:srt', `protocol:${scheme}`]
    }
    return {
      path: { alwaysAvailable: ctx.settings.keepAliveOnSourceLoss, ...sourceTrackCount(config.audioTracks) },
      worker: { label: `Pull ${scheme.toUpperCase()}`, argv, restart: 'always', needs }
    }
  },
  probe: (config) => ({ input: pullInput(config.url, config.username, config.password) })
})

const ipv4 = z
  .string()
  .trim()
  .regex(/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/, 'Must be an IPv4 address')
const multicastGroup = ipv4.regex(/^(?:22[4-9]|23\d)\./, 'Multicast groups are 224.0.0.0 to 239.255.255.255')

function udpListenUrl(config: {
  port: number
  multicastGroup?: string | undefined
  exposure: 'local' | 'lan'
  interfaceAddress?: string | undefined
}): string {
  // Multicast is by nature a LAN stream; a unicast one can be kept to this computer.
  const local = config.multicastGroup
    ? config.interfaceAddress
    : (config.interfaceAddress ?? (config.exposure === 'local' ? '127.0.0.1' : undefined))
  // fifo_size=0 reads the socket directly. ffmpeg's own receive thread, the default, delivered nothing
  // at all on Windows with ffmpeg 8.0 (measured: the same stream arrived fine in every other program),
  // so the kernel buffer is enlarged instead to ride out a busy moment.
  return (
    `udp://${config.multicastGroup ?? '0.0.0.0'}:${config.port}?fifo_size=0&buffer_size=4194304` +
    (local ? `&localaddr=${local}` : '')
  )
}

export const udpInput = defineBlock({
  type: 'input.udp',
  category: 'input',
  ui: {
    label: 'UDP / multicast in',
    description: 'Receive an MPEG-TS stream over UDP, unicast or multicast, as broadcast encoders send it',
    icon: '📥',
    summary: (c) => `${text(c.multicastGroup) || 'UDP'} port ${text(c.port)}`
  },
  config: z.object({
    port: port.default(5000).meta({ title: 'Port (UDP)' }),
    multicastGroup: multicastGroup.optional().meta({
      title: 'Multicast group',
      description: 'For example 239.1.1.1. Leave empty to receive a stream sent straight to this computer'
    }),
    exposure: exposure.default('lan'),
    interfaceAddress: ipv4.optional().meta({
      title: 'Network interface address',
      description: "This computer's address on the network the stream arrives on, if it has several"
    }),
    audioTracks: sourceAudioTracks
  }),
  plan(config, ctx) {
    const url = udpListenUrl(config)
    return {
      path: { alwaysAvailable: ctx.settings.keepAliveOnSourceLoss, ...sourceTrackCount(config.audioTracks) },
      worker: {
        label: 'UDP in',
        argv: [
          '-i',
          url,
          ...copyAv(config.audioTracks),
          '-f',
          'mpegts',
          [ctx.hub(ctx.self, 'srt', 'publish')]
        ],
        restart: 'always',
        needs: ['protocol:udp', 'protocol:srt']
      }
    }
  },
  // A port can be bound once: while the pipeline is listening on it, nothing else can.
  probe: (config) => ({ input: ['-i', udpListenUrl(config)], exclusive: true })
})

const PATTERNS = {
  bars: { label: 'Colour bars (SMPTE)', source: 'smptehdbars' },
  card: { label: 'Moving test card', source: 'testsrc2' },
  black: { label: 'Black', source: 'color=c=black' }
} as const

/** Tone per audio track: the first is the 1 kHz line-up tone, the rest identify their track. */
const TRACK_TONES = [1000, 440, 880, 1320, 1760, 2200, 2640, 3080]

export const testPatternInput = defineBlock({
  type: 'input.testPattern',
  category: 'input',
  ui: {
    label: 'Test signal',
    description: 'Colour bars or a test card with a tone: a source for trying a pipeline or lining up a link',
    icon: '🧪',
    summary: (c) =>
      `${text(c.width)}×${text(c.height)} · ${text(c.fps)} fps${c.tone === false ? '' : ' · tone'}`
  },
  config: z.object({
    pattern: z
      .enum(['bars', 'card', 'black'])
      .default('bars')
      .meta({
        title: 'Picture',
        labels: Object.fromEntries(Object.entries(PATTERNS).map(([k, v]) => [k, v.label]))
      }),
    width: even(z.number().int().min(160).max(3840)).default(1280).meta({ title: 'Width' }),
    height: even(z.number().int().min(90).max(2160)).default(720).meta({ title: 'Height' }),
    fps: frameRate.default(30).meta({ title: 'Frame rate' }),
    tone: z.boolean().default(true).meta({
      title: 'Tone (1 kHz)',
      description: 'Line-up tone at −18 dBFS. Off sends silence'
    }),
    audioTrackCount: audioTrackCount.meta({
      title: 'Audio tracks',
      description:
        'Send several audio tracks, to try a multi-track pipeline. Each further track carries a different tone (440 Hz, 880 Hz, …) so they can be told apart'
    })
  }),
  plan(config, ctx) {
    const { width: w, height: h, fps } = config
    const rate = fpsRational(fps)
    const picture = PATTERNS[config.pattern].source
    const gop = String(gopFrames(fps, 2))
    const tracks = config.audioTrackCount
    const sound = (track: number): Arg[] => [
      ...['-re', '-f', 'lavfi', '-i'],
      config.tone
        ? `sine=frequency=${TRACK_TONES[track]}:sample_rate=${AUDIO_SAMPLE_RATE}`
        : `anullsrc=r=${AUDIO_SAMPLE_RATE}:cl=stereo`
    ]
    return {
      path: { alwaysAvailable: false, ...(tracks > 1 ? { audioTracks: tracks } : {}) },
      worker: {
        label: `Test signal ${w}x${h}@${fps}`,
        argv: [
          ...[
            '-re',
            '-f',
            'lavfi',
            '-i',
            `${picture}${picture.includes('=') ? ':' : '='}s=${w}x${h}:r=${rate}`
          ],
          ...Array.from({ length: tracks }, (_, i) => sound(i)).flat(),
          // Without a map ffmpeg would send one sound track only. Inputs 1, 2, … are the tracks.
          ...(tracks > 1
            ? ['-map', '0:v:0', ...Array.from({ length: tracks }, (_, i) => ['-map', `${i + 1}:a:0`]).flat()]
            : []),
          // No B-frames: a test signal should add as little delay of its own as it can.
          ...['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'],
          ...['-b:v', '2500k', '-maxrate', '2500k', '-bufsize', '5000k'],
          ...['-g', gop, '-keyint_min', gop, '-sc_threshold', '0', '-bf', '0'],
          // The tone is generated mono at one eighth of full scale (−18 dBFS). Copy it to both channels:
          // letting ffmpeg up-mix would spread it at −3 dB each, and a line-up tone must read what it says.
          ...['-af', 'pan=stereo|c0=c0|c1=c0'],
          ...['-c:a', 'aac', '-b:a', '128k', '-ar', String(AUDIO_SAMPLE_RATE), '-ac', '2'],
          ...publishToHub(ctx.hub(ctx.self, 'rtsp', 'publish'))
        ],
        restart: 'always',
        needs: ['encoder:libx264', 'encoder:aac']
      }
    }
  }
})
