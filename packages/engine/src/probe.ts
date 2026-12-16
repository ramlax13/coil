import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { SourceAudioTrack, SourceProbe } from '@coil/schema'

/** ffprobe sits beside ffmpeg in every distribution of it. */
export const ffprobeBeside = (ffmpeg: string): string =>
  ffmpeg.replace(/ffmpeg(\.exe)?$/i, (_m, ext: string | undefined) => 'ffprobe' + (ext ?? ''))

const ENTRIES = [
  'stream=index,id,codec_type,codec_name,width,height,avg_frame_rate,channels,channel_layout,sample_rate',
  'stream_tags=language,title',
  // Closed captions are not a track: they ride inside the pictures, so the first few are decoded to
  // see whether any carry them.
  'frame=stream_index',
  'frame_side_data=side_data_type'
].join(':')

/** How much of the source is read to look for captions: about a second of a typical stream. */
const CAPTION_SCAN = '%+#90'

/** ffprobe arguments that list a source's tracks as JSON. `input` ends in the source's address. */
export const probeArgs = (input: readonly string[]): string[] => [
  ...['-v', 'error', '-read_intervals', CAPTION_SCAN, '-show_entries', ENTRIES, '-of', 'json'],
  ...input
]

interface RawStream {
  id?: string
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  channels?: number
  channel_layout?: string
  sample_rate?: string
  tags?: Record<string, string | undefined>
}

interface RawFrame {
  side_data_list?: { side_data_type?: string }[]
}

const rate = (text: string | undefined): number | undefined => {
  const [num, den] = (text ?? '').split('/').map(Number)
  if (!num || !den) return undefined
  return Math.round((num / den) * 1000) / 1000
}

/** Container tags are upper case in some files (`LANGUAGE`) and lower in others. */
const tag = (s: RawStream, name: string): string | undefined => {
  const found = Object.entries(s.tags ?? {})
    .find(([key]) => key.toLowerCase() === name)?.[1]
    ?.trim()
  return found ? found : undefined
}

/** `und` is how containers write "no language given". */
const languageOf = (s: RawStream): string | undefined => {
  const language = tag(s, 'language')?.toLowerCase()
  return language && language !== 'und' ? language : undefined
}

/** Turn ffprobe's JSON into what the editor shows. Tolerant: a field that is missing or odd is left out. */
export function parseProbe(json: string): SourceProbe {
  let streams: RawStream[] = []
  let captions = false
  try {
    const parsed = JSON.parse(json) as { streams?: RawStream[]; frames?: RawFrame[] }
    if (Array.isArray(parsed.streams)) streams = parsed.streams
    if (Array.isArray(parsed.frames)) {
      captions = parsed.frames.some((f) =>
        f.side_data_list?.some((d) => /closed captions/i.test(d.side_data_type ?? ''))
      )
    }
  } catch {
    // Not JSON: treated as a source with nothing in it.
  }
  const result: SourceProbe = { audio: [], subtitles: [] }
  for (const s of streams) {
    const codec = s.codec_name ?? 'unknown'
    if (s.codec_type === 'video' && !result.video && s.width && s.height) {
      const fps = rate(s.avg_frame_rate)
      result.video = {
        codec,
        width: s.width,
        height: s.height,
        ...(fps ? { fps } : {}),
        ...(captions ? { closedCaptions: true } : {})
      }
    } else if (s.codec_type === 'audio') {
      const language = languageOf(s)
      const title = tag(s, 'title')
      const sampleRate = Number(s.sample_rate)
      const pid = s.id === undefined ? NaN : Number(s.id)
      const track: SourceAudioTrack = {
        // Position among the audio tracks, in the order ffmpeg's `0:a:N` counts them.
        position: result.audio.length + 1,
        codec,
        ...(s.channels ? { channels: s.channels } : {}),
        ...(s.channel_layout && s.channel_layout !== 'unknown' ? { layout: s.channel_layout } : {}),
        ...(Number.isInteger(sampleRate) && sampleRate > 0 ? { sampleRate } : {}),
        ...(language ? { language } : {}),
        ...(title ? { title: title.slice(0, 80) } : {}),
        ...(Number.isInteger(pid) ? { pid } : {})
      }
      result.audio.push(track)
    } else if (s.codec_type === 'subtitle') {
      const language = languageOf(s)
      result.subtitles.push({ codec, ...(language ? { language } : {}) })
    }
  }
  return result
}

export interface ProbeRun {
  /** Resolves with ffprobe's JSON, or rejects with the last thing it said. */
  result: Promise<string>
  child: ChildProcess
}

/** Run ffprobe with a deadline. A source that never answers must not leave a process behind. */
export function runProbe(ffprobe: string, args: string[], timeoutMs: number): ProbeRun {
  let child!: ChildProcess
  const result = new Promise<string>((resolve, reject) => {
    child = execFile(
      ffprobe,
      args,
      { windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 << 20 },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout)
        const timedOut = (err as { killed?: boolean }).killed === true
        const lines = stderr
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
        reject(
          new Error(
            timedOut
              ? 'The source did not answer in time'
              : (lines[lines.length - 1] ?? (err instanceof Error ? err.message : 'ffprobe failed'))
          )
        )
      }
    )
  })
  return { result, child }
}
