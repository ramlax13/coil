import { z } from 'zod'
import type { Arg } from '@coil/schema'
import { SecretRefSchema } from '@coil/schema'
import { defineBlock } from './define'
import type { BlockPlan, PlanContext } from './define'
import {
  absolutePath,
  exposure,
  host,
  MAX_AUDIO_TRACKS,
  normalizeDir,
  parseLanguages,
  parseStreamTracks,
  port,
  RW_TIMEOUT,
  srtCallerUrl,
  streamAudioTracks,
  trackLanguages,
  urlUsername,
  urlWithLogin
} from './fields'

const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')

type PlanDiagnostic = NonNullable<BlockPlan['diagnostics']>[number]

// Outputs copy; they never encode. They read the hub over RTMP (or SRT for MPEG-TS
// destinations), never RTSP: RTP carries no DTS, and with B-frames a copied
// stream then has unusable timestamps.
/**
 * How long ffmpeg studies the hub's MPEG-TS before it starts copying it. Left to itself it takes
 * five seconds, and then releases what it held back in one burst: a slow start after every restart,
 * and a burst a receiver may not swallow. One second finds every track (measured with H.265,
 * two-second keyframes, B-frames and three audio tracks) and starts in about half a second.
 *
 * For MPEG-TS only. The same was tried on RTMP reads and taken out again: MPEG-TS names its tracks
 * up front, but over RTMP a track exists for the reader only once its first packet has come, and on
 * a stream that has just started the picture can arrive after the first second. Two outputs then
 * went out with sound and no picture.
 */
const BRIEF_LOOK: Arg[] = ['-analyzeduration', '1000000']

const readHubRtmp = (ctx: PlanContext): Arg[] => {
  // Plain RTMP carries H.264 and one AAC track. Anything more travels as "enhanced RTMP", and the hub
  // sends it only to a reader that says it understands it. Without `hvc1` the hub drops an H.265
  // video track and the output is sound only; without `mp4a` it drops every audio track but the first.
  const enhanced = [
    ...(ctx.upstreamVideoCodec === 'hevc' ? ['hvc1'] : []),
    ...(ctx.upstreamAudioTracks > 1 ? ['mp4a'] : [])
  ]
  return [
    ...RW_TIMEOUT,
    ...(enhanced.length > 0 ? ['-rtmp_enhanced_codecs', enhanced.join(',')] : []),
    '-i',
    [ctx.hub(ctx.upstream, 'rtmp', 'read')]
  ]
}

/** For destinations that carry MPEG-TS: the hub hands it over as MPEG-TS, so nothing is repackaged twice. */
const readHubSrt = (ctx: PlanContext): Arg[] => [...BRIEF_LOOK, '-i', [ctx.hub(ctx.upstream, 'srt', 'read')]]

const COPY: Arg[] = ['-c', 'copy']

interface AudioChoice {
  /** `-map` arguments, or none when ffmpeg's own choice (the one video, the one audio) is already right. */
  maps: Arg[]
  /** How many audio tracks the output sends. */
  count: number
  diagnostics: PlanDiagnostic[]
}

/**
 * The audio tracks an output sends, out of those its stream carries.
 *
 * `picks` are 0-based positions in the order they should leave, or `all`. With a single-track stream
 * and nothing to rearrange there is nothing to map, unless `explicit` asks for a fixed stream order
 * (MPEG-TS PIDs are assigned by position).
 */
function chooseAudio(
  ctx: PlanContext,
  field: string,
  picks: readonly number[] | 'all',
  explicit = false
): AudioChoice {
  const available = ctx.upstreamAudioTracks
  const chosen = picks === 'all' ? Array.from({ length: available }, (_, i) => i) : picks
  const missing = chosen.find((i) => i >= available)
  if (missing !== undefined) {
    return {
      maps: [],
      count: chosen.length,
      diagnostics: [
        {
          severity: 'error',
          code: 'output.audioTrackMissing',
          field,
          message: `This output is set to send audio track ${missing + 1}, but the stream it is connected to carries ${available === 1 ? 'only one' : `only ${available}`}.`
        }
      ]
    }
  }
  if (available === 1) {
    // Optional, as it always was: a stream with no sound still goes out.
    const maps = chosen.flatMap(() => ['-map', '0:a:0?'])
    return {
      maps: explicit || chosen.length !== 1 ? ['-map', '0:v:0', ...maps] : [],
      count: chosen.length,
      diagnostics: []
    }
  }
  return {
    maps: ['-map', '0:v:0', ...chosen.flatMap((i) => ['-map', `0:a:${i}`])],
    count: chosen.length,
    diagnostics: []
  }
}

/** Language labels for the tracks sent, in order. The hub carries none, so they are set where the stream leaves. */
function labelAudio(
  languages: string | undefined,
  count: number
): { args: Arg[]; diagnostics: PlanDiagnostic[] } {
  const codes = parseLanguages(languages)
  return {
    args: codes.slice(0, count).flatMap((code, i) => [`-metadata:s:a:${i}`, `language=${code}`]),
    diagnostics:
      codes.length > count
        ? [
            {
              severity: 'warning',
              code: 'output.languagesUnused',
              field: 'audioLanguages',
              message: `${codes.length} track languages are given but this output sends ${count === 1 ? 'one audio track' : `${count} audio tracks`}; the extra ones are ignored.`
            }
          ]
        : []
  }
}

const oneAudioTrack = z.number().int().min(1).max(MAX_AUDIO_TRACKS).default(1).meta({
  title: 'Audio track',
  description: 'Which audio track to send, when the stream carries several. This kind of output takes one'
})

const manyAudioTracks = streamAudioTracks.default('all').meta({
  title: 'Audio tracks',
  description: 'Which audio tracks to send, in order: all, or a list such as 2, 1'
})

const audioLanguages = trackLanguages.optional().meta({
  title: 'Track languages',
  description: 'Labels for the audio tracks sent, in order, as three-letter codes. For example eng, spa'
})

// ----- MPEG-TS identifiers -----

// What ffmpeg's MPEG-TS muxer uses when told nothing.
const DEFAULT_PMT_PID = 4096
const DEFAULT_VIDEO_PID = 256
const DEFAULT_AUDIO_PID = 257

/** PIDs below 32 are reserved for tables; 8187 and up are reserved too (8191 is the null packet). */
const pid = z.number().int().min(32).max(8186)

const serviceText = z
  .string()
  .trim()
  .min(1)
  .max(64)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'Must be a single line')

/** Settings a receiver that expects fixed identifiers needs: an IRD, a multiplexer, an IPTV head-end. */
const transportStreamFields = {
  serviceName: serviceText.optional().meta({
    title: 'Service name',
    description: 'The channel name a receiver shows'
  }),
  serviceProvider: serviceText.optional().meta({ title: 'Service provider' }),
  serviceId: z.number().int().min(1).max(65535).optional().meta({
    title: 'Service ID',
    description: 'The program number. 1 if left empty'
  }),
  pmtPid: pid.optional().meta({ title: 'PMT PID', description: 'In decimal. 4096 if left empty' }),
  videoPid: pid.optional().meta({
    title: 'Video PID',
    description: 'In decimal. 256 if left empty. The clock reference (PCR) travels on this PID'
  }),
  audioPid: pid.optional().meta({
    title: 'First audio PID',
    description: 'In decimal. 257 if left empty. Further audio tracks take the PIDs that follow'
  })
}

interface TransportStreamConfig {
  serviceName?: string | undefined
  serviceProvider?: string | undefined
  serviceId?: number | undefined
  pmtPid?: number | undefined
  videoPid?: number | undefined
  audioPid?: number | undefined
}

/** True when PIDs are set, which fixes the order of the streams in the output. */
const fixesPids = (c: TransportStreamConfig): boolean =>
  c.pmtPid !== undefined || c.videoPid !== undefined || c.audioPid !== undefined

function transportStream(
  c: TransportStreamConfig,
  audioCount: number
): { args: Arg[]; diagnostics: PlanDiagnostic[] } {
  const args: Arg[] = []
  const diagnostics: PlanDiagnostic[] = []
  if (fixesPids(c)) {
    // Every PID is written out once any is set, so a chosen one can never land on a default.
    const used: { pid: number; what: string; field: string }[] = [
      { pid: c.pmtPid ?? DEFAULT_PMT_PID, what: 'the PMT', field: 'pmtPid' },
      { pid: c.videoPid ?? DEFAULT_VIDEO_PID, what: 'video', field: 'videoPid' },
      ...Array.from({ length: audioCount }, (_, i) => ({
        pid: (c.audioPid ?? DEFAULT_AUDIO_PID) + i,
        what: audioCount > 1 ? `audio track ${i + 1}` : 'audio',
        field: 'audioPid'
      }))
    ]
    for (const [i, a] of used.entries()) {
      const clash = used.slice(0, i).find((b) => b.pid === a.pid)
      if (clash) {
        diagnostics.push({
          severity: 'error',
          code: 'output.pidClash',
          field: a.field,
          message: `PID ${a.pid} is used for both ${clash.what} and ${a.what}. Give each its own.`
        })
      } else if (a.pid > 8186) {
        diagnostics.push({
          severity: 'error',
          code: 'output.pidRange',
          field: a.field,
          message: `The PID for ${a.what} would be ${a.pid}; the highest usable PID is 8186.`
        })
      }
    }
    args.push('-mpegts_pmt_start_pid', String(used[0]!.pid))
    // Output stream 0 is the video and the audio tracks follow: chooseAudio maps them in that order.
    used.slice(1).forEach((u, stream) => args.push('-streamid', `${stream}:${u.pid}`))
  }
  if (c.serviceId !== undefined) args.push('-mpegts_service_id', String(c.serviceId))
  if (c.serviceName) args.push('-metadata', `service_name=${c.serviceName}`)
  if (c.serviceProvider) args.push('-metadata', `service_provider=${c.serviceProvider}`)
  return { args, diagnostics }
}

const withDiagnostics = (...groups: PlanDiagnostic[][]): { diagnostics?: PlanDiagnostic[] } => {
  const all = groups.flat()
  return all.length > 0 ? { diagnostics: all } : {}
}

export const rtmpOutput = defineBlock({
  type: 'output.rtmp',
  category: 'output',
  ui: {
    label: 'RTMP destination',
    description: 'Send to Twitch, YouTube, Kick or any RTMP(S) server',
    icon: '📺',
    // Server addresses the platforms publish. The stream key always comes from the user's own account.
    presets: [
      { label: 'Twitch', config: { url: 'rtmp://live.twitch.tv/app' } },
      {
        label: 'YouTube',
        config: {
          url: 'rtmp://a.rtmp.youtube.com/live2',
          backupUrl: 'rtmp://b.rtmp.youtube.com/live2?backup=1'
        }
      },
      { label: 'Facebook', config: { url: 'rtmps://live-api-s.facebook.com:443/rtmp' } }
    ]
  },
  config: z.object({
    url: z
      .string()
      .trim()
      .regex(
        /^rtmps?:\/\/[^\s/?#]+(?:\/[^\s?#]*)?$/,
        'Must be an rtmp:// or rtmps:// URL without a query string'
      )
      .meta({ title: 'Server URL', description: 'For example rtmp://live.twitch.tv/app' }),
    streamKey: SecretRefSchema.optional().meta({ title: 'Stream key' }),
    backupUrl: z
      .string()
      .trim()
      .regex(/^rtmps?:\/\/[^\s/?#]+(?:\/[^\s?#]*)?(?:\?[^\s#]*)?$/, 'Must be an rtmp:// or rtmps:// URL')
      .optional()
      .meta({
        title: 'Backup server URL',
        description:
          'Tried, with the same stream key, when the main server cannot be reached. For example rtmp://b.rtmp.youtube.com/live2?backup=1'
      }),
    audioTrack: oneAudioTrack
  }),
  plan(config, ctx) {
    const base = config.url.replace(/\/+$/, '')
    const audio = chooseAudio(ctx, 'audioTrack', [config.audioTrack - 1])
    // The key goes after the server address as its last path part, whichever server that is.
    const command = (server: string): Arg[] => [
      ...readHubRtmp(ctx),
      ...audio.maps,
      ...COPY,
      ...RW_TIMEOUT,
      '-f',
      'flv',
      '-flvflags',
      'no_duration_filesize',
      config.streamKey ? [server + '/', { secret: config.streamKey.$secret }] : server
    ]
    return {
      worker: {
        label: `RTMP → ${new URL(base.replace(/^rtmps?:/, 'http:')).host}`,
        argv: command(base),
        ...(config.backupUrl ? { backupArgv: command(config.backupUrl.replace(/\/+$/, '')) } : {}),
        restart: 'always',
        needs: ['protocol:rtmp']
      },
      ...withDiagnostics(
        audio.diagnostics,
        ctx.upstreamVideoCodec === 'hevc'
          ? [
              {
                severity: 'warning',
                code: 'output.hevcOverRtmp',
                message:
                  'This destination is being sent H.265. YouTube accepts that over RTMP; many platforms, Twitch included, expect H.264. Check that yours does.'
              }
            ]
          : []
      )
    }
  }
})

export const srtOutput = defineBlock({
  type: 'output.srt',
  category: 'output',
  ui: { label: 'SRT destination', description: 'Call an SRT listener and send it the stream', icon: '🚀' },
  config: z.object({
    host: host.meta({ title: 'Host' }),
    port: port.meta({ title: 'Port' }),
    latencyMs: z.number().int().min(20).max(8000).default(200).meta({ title: 'Latency (ms)' }),
    streamId: z.string().max(512).optional().meta({ title: 'Stream ID' }),
    passphrase: SecretRefSchema.optional().meta({ title: 'Passphrase' }),
    audioTracks: manyAudioTracks,
    audioLanguages,
    ...transportStreamFields
  }),
  plan(config, ctx) {
    const audio = chooseAudio(ctx, 'audioTracks', parseStreamTracks(config.audioTracks), fixesPids(config))
    const labels = labelAudio(config.audioLanguages, audio.count)
    const ts = transportStream(config, audio.count)
    return {
      worker: {
        label: `SRT → ${config.host}:${config.port}`,
        argv: [
          ...readHubSrt(ctx),
          ...audio.maps,
          ...COPY,
          ...labels.args,
          '-f',
          'mpegts',
          ...ts.args,
          srtCallerUrl(config, '&pkt_size=1316')
        ],
        restart: 'always',
        needs: ['protocol:srt']
      },
      ...withDiagnostics(audio.diagnostics, labels.diagnostics, ts.diagnostics)
    }
  }
})

export const srtListenOutput = defineBlock({
  type: 'output.srtListen',
  category: 'output',
  ui: {
    label: 'SRT for receivers',
    description: 'Let decoders and players call in over SRT and take the stream, as many as you like',
    icon: '📡',
    summary: (c) => `Port ${text(c.port)} · ${c.exposure === 'local' ? 'this computer only' : 'network'}`
  },
  config: z.object({
    port: port.default(8890).meta({
      title: 'Port (UDP)',
      description: 'Shared with SRT ingest blocks, if the pipeline has any'
    }),
    exposure: exposure.default('lan'),
    streamKey: SecretRefSchema.meta({
      title: 'Access key',
      description: 'A receiver must present this key to be sent the stream'
    })
  }),
  plan(config) {
    // No process: the hub already holds the stream and speaks SRT. Each receiver that calls in with
    // the key is sent it, with its tracks and captions as they are.
    return { serve: { protocol: 'srt', exposure: config.exposure, port: config.port, key: config.streamKey } }
  }
})

export const udpOutput = defineBlock({
  type: 'output.udp',
  category: 'output',
  ui: {
    label: 'UDP / multicast out',
    description: 'Send MPEG-TS over UDP to an address or a multicast group, for decoders and IPTV networks',
    icon: '📤',
    summary: (c) => (text(c.host) ? `${text(c.host)}:${text(c.port)}` : 'No address set')
  },
  config: z.object({
    host: host.meta({
      title: 'Address',
      description: 'A receiver, or a multicast group such as 239.1.1.1'
    }),
    port: port.default(5000).meta({ title: 'Port (UDP)' }),
    ttl: z.number().int().min(1).max(255).default(16).meta({
      title: 'Multicast TTL',
      description: 'How many routers a multicast stream may cross. 1 keeps it on the local network'
    }),
    muxRateKbps: z.number().int().min(500).max(100000).optional().meta({
      title: 'Constant total rate (kbps)',
      description:
        'Pads the stream to exactly this rate, which some hardware decoders and links require. Must be above the video and audio bitrate together'
    }),
    audioTracks: manyAudioTracks,
    audioLanguages,
    ...transportStreamFields
  }),
  plan(config, ctx) {
    const audio = chooseAudio(ctx, 'audioTracks', parseStreamTracks(config.audioTracks), fixesPids(config))
    const labels = labelAudio(config.audioLanguages, audio.count)
    const ts = transportStream(config, audio.count)
    return {
      worker: {
        label: `UDP → ${config.host}:${config.port}`,
        argv: [
          ...readHubSrt(ctx),
          ...audio.maps,
          ...COPY,
          ...labels.args,
          '-f',
          'mpegts',
          ...(config.muxRateKbps ? ['-muxrate', `${config.muxRateKbps}k`] : []),
          ...ts.args,
          // 1316 bytes is seven TS packets: the largest payload that fits one Ethernet frame.
          `udp://${config.host}:${config.port}?pkt_size=1316&ttl=${config.ttl}`
        ],
        restart: 'always',
        needs: ['protocol:srt', 'protocol:udp']
      },
      ...withDiagnostics(audio.diagnostics, labels.diagnostics, ts.diagnostics)
    }
  }
})

const RTSP_URL = /^rtsps?:\/\/[^\s/@]+\/[^\s?#]+$/

export const rtspOutput = defineBlock({
  type: 'output.rtsp',
  category: 'output',
  ui: {
    label: 'RTSP destination',
    description: 'Publish to an RTSP server, such as a media server or a video wall controller',
    icon: '🎥',
    summary: (c) => text(c.url).replace(/^rtsps?:\/\//, '') || 'No server set'
  },
  config: z.object({
    url: z
      .string()
      .trim()
      .regex(RTSP_URL, 'Must be an rtsp:// or rtsps:// URL with a path and no user name or password')
      .meta({ title: 'Server URL', description: 'For example rtsp://192.168.1.50:8554/live/main' }),
    username: urlUsername.optional().meta({ title: 'User name' }),
    password: SecretRefSchema.optional().meta({ title: 'Password' }),
    // No language labels here: RTSP has nowhere to put them.
    audioTracks: manyAudioTracks
  }),
  plan(config, ctx) {
    const audio = chooseAudio(ctx, 'audioTracks', parseStreamTracks(config.audioTracks))
    return {
      worker: {
        label: `RTSP → ${new URL(config.url.replace(/^rtsps?:/, 'http:')).host}`,
        argv: [
          ...readHubRtmp(ctx),
          ...audio.maps,
          ...COPY,
          '-f',
          'rtsp',
          '-rtsp_transport',
          'tcp',
          urlWithLogin(config.url, config.username, config.password)
        ],
        restart: 'always',
        needs: ['protocol:rtmp']
      },
      ...withDiagnostics(audio.diagnostics)
    }
  }
})

export const hlsOutput = defineBlock({
  type: 'output.hls',
  category: 'output',
  ui: {
    label: 'HLS to folder',
    description: 'Write a live HLS playlist and segments to a folder',
    icon: '🌐'
  },
  config: z.object({
    dir: absolutePath.meta({ title: 'Output folder', format: 'directory' }),
    segmentSeconds: z.number().int().min(1).max(10).default(4).meta({ title: 'Segment length (s)' }),
    playlistSize: z.number().int().min(2).max(60).default(6).meta({ title: 'Segments kept in playlist' }),
    audioTrack: oneAudioTrack
  }),
  plan(config, ctx) {
    const dir = normalizeDir(config.dir)
    const audio = chooseAudio(ctx, 'audioTrack', [config.audioTrack - 1])
    return {
      worker: {
        label: 'HLS to folder',
        argv: [
          ...readHubRtmp(ctx),
          ...audio.maps,
          ...COPY,
          '-f',
          'hls',
          '-hls_time',
          String(config.segmentSeconds),
          '-hls_list_size',
          String(config.playlistSize),
          '-hls_flags',
          'delete_segments',
          // Epoch-based numbering: a restarted worker never reuses a segment name a player has cached.
          '-hls_start_number_source',
          'epoch',
          '-hls_segment_filename',
          `${dir}/segment_%d.ts`,
          `${dir}/playlist.m3u8`
        ],
        restart: 'always',
        needs: ['protocol:rtmp']
      },
      ...withDiagnostics(audio.diagnostics)
    }
  }
})

// Each of these survives the recorder being killed mid-write: everything up to the last few seconds plays.
const RECORD_FORMATS = {
  mkv: { label: 'MKV (safest)', muxer: 'matroska', options: [] },
  mp4: {
    label: 'MP4 (fragmented, plays everywhere)',
    muxer: 'mp4',
    options: ['-segment_format_options', 'movflags=+frag_keyframe+empty_moov+default_base_moof']
  },
  ts: { label: 'MPEG-TS (for broadcast tools)', muxer: 'mpegts', options: [] }
} as const

export const recordOutput = defineBlock({
  type: 'output.record',
  category: 'output',
  ui: {
    label: 'Record to folder',
    description: 'Save the stream to disk as MKV, MP4 or TS files',
    icon: '⏺️'
  },
  config: z.object({
    dir: absolutePath.meta({ title: 'Recordings folder', format: 'directory' }),
    format: z
      .enum(['mkv', 'mp4', 'ts'])
      .default('mkv')
      .meta({
        title: 'File type',
        labels: Object.fromEntries(Object.entries(RECORD_FORMATS).map(([k, v]) => [k, v.label]))
      }),
    segmentMinutes: z
      .number()
      .int()
      .min(1)
      .max(720)
      .default(60)
      .meta({ title: 'Start a new file every (min)' }),
    audioTracks: manyAudioTracks,
    audioLanguages
  }),
  plan(config, ctx) {
    const dir = normalizeDir(config.dir)
    const format = RECORD_FORMATS[config.format]
    const audio = chooseAudio(ctx, 'audioTracks', parseStreamTracks(config.audioTracks))
    const labels = labelAudio(config.audioLanguages, audio.count)
    return {
      worker: {
        label: 'Recorder',
        argv: [
          ...readHubRtmp(ctx),
          ...audio.maps,
          ...COPY,
          ...labels.args,
          // Timestamped names mean a restart never overwrites a recording.
          '-f',
          'segment',
          '-segment_format',
          format.muxer,
          ...format.options,
          '-segment_time',
          String(config.segmentMinutes * 60),
          '-reset_timestamps',
          '1',
          '-strftime',
          '1',
          `${dir}/rec-%Y%m%d-%H%M%S.${config.format}`
        ],
        restart: 'always',
        needs: ['protocol:rtmp']
      },
      ...withDiagnostics(audio.diagnostics, labels.diagnostics)
    }
  }
})
