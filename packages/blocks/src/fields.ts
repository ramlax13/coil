import { z } from 'zod'
import type { Arg, ArgPart, SecretRef } from '@coil/schema'

/** Shared field schemas and argv helpers used by several blocks. */

const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|[\\/])/

/** An absolute filesystem path. Absolute so it can never be read as an ffmpeg option. */
export const absolutePath = z
  .string()
  .trim()
  .min(1, 'Required')
  .regex(ABSOLUTE_PATH, 'Must be an absolute path')

/** Hostname or IP literal: nothing that could smuggle extra URL parts. */
export const host = z
  .string()
  .trim()
  .min(1, 'Required')
  .regex(/^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])$/, 'Not a valid host name or IP')

export const port = z.number().int().min(1).max(65535)

export const exposure = z.enum(['local', 'lan']).meta({
  title: 'Accept connections from',
  description: 'local: this computer only. lan: any device that can reach this computer.'
})

/** Forward slashes on every platform so compiled plans are identical everywhere. ffmpeg accepts them on Windows. */
export const normalizeDir = (dir: string): string => dir.replace(/\\/g, '/').replace(/\/+$/, '')

// ----- audio tracks -----

/** The most audio tracks one stream may carry through the hub. */
export const MAX_AUDIO_TRACKS = 8

/** One entry of a source track list: a position (1 is the first audio track) or a language label. */
export type TrackPick = { index: number } | { language: string }

const SOURCE_TRACKS = /^(?:[1-9]\d?|[A-Za-z]{2,3})(?:\s*,\s*(?:[1-9]\d?|[A-Za-z]{2,3}))*$/

/**
 * Which of a source's audio tracks to bring in, and in what order: `1`, `2`, `eng`, `2, 1`, `eng, spa`.
 * A list, not "all", because the number of tracks has to be known before anything runs: an encoder's
 * fallback slate must carry the same tracks as its live stream.
 */
export const sourceAudioTracks = z
  .string()
  .trim()
  .regex(SOURCE_TRACKS, 'A list of track numbers or language codes, such as 2 or eng, spa')
  .refine((v) => v.split(',').length <= MAX_AUDIO_TRACKS, `At most ${MAX_AUDIO_TRACKS} tracks`)
  .refine(
    (v) => !v.split(',').some((entry) => entry.trim().toLowerCase() === 'all'),
    'List the tracks to bring in, such as 1, 2. How many there are has to be known before the pipeline starts'
  )
  .default('1')
  .meta({
    title: 'Audio tracks',
    // Tells the editor to offer the source's own track list beside this field.
    format: 'source-audio-tracks',
    description:
      'Which audio tracks of the source to bring in, in order. A number picks by position, a language code by label. For example 2, or eng, spa'
  })

export const parseSourceTracks = (value: string): TrackPick[] =>
  value.split(',').map((raw) => {
    const entry = raw.trim()
    return /^\d+$/.test(entry) ? { index: Number(entry) } : { language: entry.toLowerCase() }
  })

/**
 * Maps the first video stream and the chosen audio tracks, and passes them through untouched.
 *
 * The default, the first track alone, is optional so that a source with no sound still plays. Any
 * other choice is strict: a source that lacks a track the user asked for should fail and say so,
 * not run on with different tracks from the ones every block downstream was planned for.
 */
export function copyAv(tracks: string): Arg[] {
  const picks = parseSourceTracks(tracks)
  const first = picks[0]
  const audio =
    picks.length === 1 && first && 'index' in first && first.index === 1
      ? ['-map', '0:a:0?']
      : picks.flatMap((p) => ['-map', 'index' in p ? `0:a:${p.index - 1}` : `0:a:m:language:${p.language}`])
  return ['-map', '0:v:0', ...audio, '-c', 'copy']
}

/** Hub path properties for a source that brings in `tracks`. */
export const sourceTrackCount = (tracks: string): { audioTracks?: number } => {
  const n = parseSourceTracks(tracks).length
  return n > 1 ? { audioTracks: n } : {}
}

/** For sources whose sender decides the tracks (ingests) or that generate them (test signal). */
export const audioTrackCount = z.number().int().min(1).max(MAX_AUDIO_TRACKS).default(1)

/** Which tracks of a hub stream an output sends: `all`, or positions in order such as `2, 1`. */
export const streamAudioTracks = z
  .string()
  .trim()
  .regex(/^(?:all|[1-8](?:\s*,\s*[1-8])*)$/i, 'Either all, or a list of track numbers such as 2, 1')
  .refine((v) => v.split(',').length <= MAX_AUDIO_TRACKS, `At most ${MAX_AUDIO_TRACKS} tracks`)

/** 0-based positions, or `all`. */
export const parseStreamTracks = (value: string): number[] | 'all' =>
  value.toLowerCase() === 'all' ? 'all' : value.split(',').map((n) => Number(n.trim()) - 1)

/** ISO 639-2 codes, the three-letter form MPEG-TS and MP4 carry. */
export const trackLanguages = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}(?:\s*,\s*[A-Za-z]{3})*$/, 'Three-letter language codes, such as eng, spa')
  .refine((v) => v.split(',').length <= MAX_AUDIO_TRACKS, `At most ${MAX_AUDIO_TRACKS} tracks`)

export const parseLanguages = (value: string | undefined): string[] =>
  value ? value.split(',').map((code) => code.trim().toLowerCase()) : []

/** Give up on a network peer that stops responding, as a backstop to the supervisor's stall watchdog. */
export const RW_TIMEOUT: Arg[] = ['-rw_timeout', '5000000']

export const publishToHub = (url: ArgPart): Arg[] => ['-f', 'rtsp', '-rtsp_transport', 'tcp', [url]]

export interface SrtCallerOptions {
  host: string
  port: number
  latencyMs: number
  streamId?: string | undefined
  passphrase?: SecretRef | undefined
}

/** `srt://host:port?mode=caller…` as a single argv element. */
export function srtCallerUrl(o: SrtCallerOptions, extraQuery = ''): Arg {
  let url = `srt://${o.host}:${o.port}?mode=caller&latency=${o.latencyMs * 1000}${extraQuery}`
  if (o.streamId) url += `&streamid=${encodeURIComponent(o.streamId)}`
  if (!o.passphrase) return url
  return [url + '&passphrase=', { secret: o.passphrase.$secret, encode: 'uri' }]
}

// ----- picture and sound formats -----

export const AUDIO_SAMPLE_RATE = 48000

export const even = (n: z.ZodNumber) => n.refine((v) => v % 2 === 0, 'Must be an even number')

/** Frame rates a block can be set to. The fractional ones are the NTSC-derived broadcast rates. */
export const frameRate = z.literal([23.976, 24, 25, 29.97, 30, 50, 59.94, 60])

const EXACT_RATES: Record<number, string> = {
  23.976: '24000/1001',
  29.97: '30000/1001',
  59.94: '60000/1001'
}

/** A frame rate the way ffmpeg should be given it: `30`, or `30000/1001` for 29.97. */
export const fpsRational = (fps: number): string => EXACT_RATES[fps] ?? String(fps)

/** Frames between keyframes for an interval in seconds. */
export const gopFrames = (fps: number, seconds: number): number => Math.round(fps * seconds)

// ----- filter graph text -----

/**
 * Escape a value for use as one option of one filter (`drawtext=text=<here>`).
 *
 * ffmpeg unescapes twice: once when it splits the graph into filters (`\ ' [ ] , ;` are special) and
 * once when it splits a filter into options (`\ ' :`). A value has to survive both, so it is escaped
 * for the inner level first and the result is escaped again for the outer one.
 */
export const filterValue = (value: string): string =>
  value.replace(/[\\':]/g, '\\$&').replace(/[\\'[\],;]/g, '\\$&')

/** A file path as a filter option value. Forward slashes, so no path separator needs escaping. */
export const filterPath = (path: string): string => filterValue(path.replace(/\\/g, '/'))

/** One line of text a user typed, to be drawn on the picture. */
export const displayText = z
  .string()
  .trim()
  .min(1, 'Required')
  .max(200)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'Must be a single line')

export const color = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Must be a colour like #ffffff')

/** `#rrggbb` as ffmpeg writes colours, with optional opacity from 0 to 1. */
export const ffColor = (hex: string, opacity = 1): string =>
  `0x${hex.slice(1).toLowerCase()}${opacity < 1 ? `@${opacity}` : ''}`

export const position = z.enum([
  'top-left',
  'top-center',
  'top-right',
  'center',
  'bottom-left',
  'bottom-center',
  'bottom-right'
])
export type Position = z.infer<typeof position>

export const POSITION_LABELS: Record<Position, string> = {
  'top-left': 'Top left',
  'top-center': 'Top centre',
  'top-right': 'Top right',
  center: 'Centre',
  'bottom-left': 'Bottom left',
  'bottom-center': 'Bottom centre',
  'bottom-right': 'Bottom right'
}

/**
 * x and y expressions that put an item at `pos`, `margin` pixels in from the edges. `names` are
 * what the filter calls the frame's and the item's width and height (they differ between filters).
 */
export function placeAt(
  pos: Position,
  margin: number,
  names: { frameW: string; frameH: string; itemW: string; itemH: string }
): { x: string; y: string } {
  const { frameW, frameH, itemW, itemH } = names
  const x = pos.endsWith('left')
    ? String(margin)
    : pos.endsWith('right')
      ? `${frameW}-${itemW}-${margin}`
      : `(${frameW}-${itemW})/2`
  const y = pos.startsWith('top')
    ? String(margin)
    : pos.startsWith('bottom')
      ? `${frameH}-${itemH}-${margin}`
      : `(${frameH}-${itemH})/2`
  return { x, y }
}

// ----- URLs with a login -----

/** A user name for the user-info part of a URL. Characters that would end that part are refused. */
export const urlUsername = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\s:@/?#]+$/, 'Must not contain spaces or any of : @ / ? #')

/**
 * `scheme://user:password@rest` as one argv element, with the password taken from the secret store
 * and percent-encoded so that an `@` or `:` in it cannot be read as part of the address.
 */
export function urlWithLogin(url: string, username?: string, password?: SecretRef): Arg {
  if (!username) return url
  const at = url.indexOf('://') + 3
  const login = encodeURIComponent(username)
  if (!password) return `${url.slice(0, at)}${login}@${url.slice(at)}`
  return [`${url.slice(0, at)}${login}:`, { secret: password.$secret, encode: 'uri' }, `@${url.slice(at)}`]
}

export interface PathField {
  key: string
  kind: 'file' | 'directory'
}

const pathFields = new WeakMap<z.ZodType, PathField[]>()

/** Fields of a block's config that hold a file or a folder, for the pre-start check. */
export function pathFieldsOf(config: z.ZodType): PathField[] {
  let fields = pathFields.get(config)
  if (!fields) {
    const schema = z.toJSONSchema(config, { io: 'input' }) as {
      properties?: Record<string, { format?: string }>
    }
    fields = []
    for (const [key, s] of Object.entries(schema.properties ?? {})) {
      if (s.format === 'file' || s.format === 'directory') fields.push({ key, kind: s.format })
    }
    pathFields.set(config, fields)
  }
  return fields
}

export interface DeviceField {
  key: string
  kind: 'video' | 'audio'
}

const deviceFields = new WeakMap<z.ZodType, DeviceField[]>()

/** Fields of a block's config that name a capture device, for the pre-start check that it is there. */
export function deviceFieldsOf(config: z.ZodType): DeviceField[] {
  let fields = deviceFields.get(config)
  if (!fields) {
    const schema = z.toJSONSchema(config, { io: 'input' }) as {
      properties?: Record<string, { format?: string }>
    }
    fields = []
    for (const [key, s] of Object.entries(schema.properties ?? {})) {
      if (s.format === 'video-device') fields.push({ key, kind: 'video' })
      if (s.format === 'audio-device') fields.push({ key, kind: 'audio' })
    }
    deviceFields.set(config, fields)
  }
  return fields
}
