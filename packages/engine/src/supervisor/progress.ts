import { StringDecoder } from 'node:string_decoder'

/**
 * A read can split a UTF-8 credential or a CRLF. Decode before redaction. Drop an oversized
 * line in full: logging just its prefix or tail could disclose part of a credential.
 */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8')
  private partial = ''
  private discarding = false

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly maxChars = 16384
  ) {}

  push(chunk: string | Uint8Array): void {
    this.consume(typeof chunk === 'string' ? chunk : this.decoder.write(chunk))
  }

  private consume(text: string): void {
    let start = 0
    for (let i = 0; i <= text.length; i++) {
      if (i !== text.length && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) continue
      if (!this.discarding) {
        if (this.partial.length + i - start > this.maxChars) {
          this.discarding = true
          this.partial = ''
          this.onLine('[overlong process line omitted]')
        } else this.partial += text.slice(start, i)
      }
      if (i === text.length) return
      if (this.partial) this.onLine(this.partial)
      this.partial = ''
      this.discarding = false
      start = i + 1
    }
  }

  flush(): void {
    this.consume(this.decoder.end())
    if (this.partial) this.onLine(this.partial)
    this.partial = ''
    this.discarding = false
  }
}

/** One block of ffmpeg `-progress` output. */
export interface ProgressRecord {
  /** Media time written so far, in microseconds. `null` while ffmpeg reports N/A. */
  outTimeUs: number | null
  videoFrames?: number
  fps?: number
  bitrateKbps?: number
  speed?: number
  dropFrames?: number
  dupFrames?: number
  /** ffmpeg says this is the final block (`progress=end`). */
  end: boolean
}

const num = (v: string | undefined): number | undefined => {
  if (v === undefined) return undefined
  const n = Number.parseFloat(v)
  return Number.isFinite(n) ? n : undefined
}

/**
 * Parses ffmpeg `-progress pipe:1` output: `key=value` lines, with a
 * `progress=continue|end` line closing each block.
 */
export class ProgressParser {
  private readonly lines: LineSplitter
  private cur: Record<string, string> = {}
  private static readonly fields = new Set([
    'out_time_us',
    'frame',
    'fps',
    'bitrate',
    'speed',
    'drop_frames',
    'dup_frames'
  ])

  constructor(onRecord: (record: ProgressRecord) => void) {
    this.lines = new LineSplitter((line) => {
      // Split on the first `=` only: values can contain `=`.
      const eq = line.indexOf('=')
      if (eq <= 0) return
      const key = line.slice(0, eq).trim()
      const value = line.slice(eq + 1).trim()
      if (key !== 'progress') {
        if (ProgressParser.fields.has(key)) this.cur[key] = value
        return
      }
      const c = this.cur
      this.cur = {}
      const record: ProgressRecord = { outTimeUs: num(c.out_time_us) ?? null, end: value === 'end' }
      const frames = num(c.frame)
      if (frames !== undefined) record.videoFrames = frames
      const fps = num(c.fps)
      if (fps !== undefined) record.fps = fps
      const bitrate = num(c.bitrate) // "2500.3kbits/s"
      if (bitrate !== undefined) record.bitrateKbps = bitrate
      const speed = num(c.speed) // "1.01x"
      if (speed !== undefined) record.speed = speed
      const drop = num(c.drop_frames)
      if (drop !== undefined) record.dropFrames = drop
      const dup = num(c.dup_frames)
      if (dup !== undefined) record.dupFrames = dup
      onRecord(record)
    })
  }

  push(chunk: string | Uint8Array): void {
    this.lines.push(chunk)
  }
}

// Lines ffmpeg ends a failure with that say only that it failed, or how to hide the failure.
const CLOSING_LINE =
  /^(?:Error opening (?:input|output) files?:|Error parsing options for |Failed to set value |To ignore this, |Conversion failed!)/

/**
 * The stderr line worth showing as the reason a process ended: normally the last one, but not one
 * of ffmpeg's closing lines when a line before it said what actually went wrong.
 */
export function reasonLine(previous: string | undefined, line: string): string {
  if (previous !== undefined && CLOSING_LINE.test(line)) return previous
  // "Stream map '' matches no streams." is what a missing audio track looks like from inside ffmpeg.
  if (/^Stream map '.*' matches no streams/.test(line)) {
    return 'A track this block is set to use is not in the stream it reads (ffmpeg: stream map matches no streams)'
  }
  return line
}
