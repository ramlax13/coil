import type { AudioLevels } from '@coil/schema'

const CR = 13
const LF = 10
/** A header block longer than this is not a multipart header: the stream is not what we expect. */
const MAX_HEADER_BYTES = 1024
/** No preview picture is anywhere near this size. */
const MAX_FRAME_BYTES = 8 << 20

/**
 * Splits ffmpeg's `-f mpjpeg` output into JPEG pictures. Each picture arrives as
 * `--boundary`, a `Content-length` header, a blank line and that many bytes, so
 * nothing depends on scanning picture data for markers.
 */
export class MpjpegParser {
  private chunks: Buffer[] = []

  constructor(private readonly onFrame: (jpeg: Buffer) => void) {}

  push(chunk: Uint8Array): void {
    this.chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    let data: Buffer | undefined
    for (;;) {
      data ??= this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks)
      const headerEnd = endOfHeader(data)
      if (headerEnd < 0) {
        if (data.length > MAX_HEADER_BYTES) throw new Error('not a multipart JPEG stream')
        break
      }
      const length = /content-length:\s*(\d+)/i.exec(data.toString('latin1', 0, headerEnd))
      if (!length) throw new Error('multipart part without a length')
      const size = Number(length[1])
      if (size > MAX_FRAME_BYTES) throw new Error('preview picture too large')
      if (data.length < headerEnd + size) break
      this.onFrame(data.subarray(headerEnd, headerEnd + size))
      data = data.subarray(headerEnd + size)
    }
    this.chunks = data.length > 0 ? [data] : []
  }
}

/** Index just past the blank line that ends a part's headers, or -1 if it has not arrived yet. */
function endOfHeader(data: Buffer): number {
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] === CR && data[i + 1] === LF && data[i + 2] === CR && data[i + 3] === LF) return i + 4
  }
  return -1
}

/** ffmpeg prints −120.7 (ebur128's floor), `-inf` or `nan` when there is nothing to measure. */
function level(text: string | undefined): number | null {
  const value = Number(text)
  return Number.isFinite(value) && value > -120 ? value : null
}

const LOUDNESS_LINE =
  /M:\s*(\S+)\s+S:\s*(\S+)\s+I:\s*(\S+)\s+LUFS\s+LRA:\s*(\S+)\s+LU\s+FTPK:\s*(.+?)\s+dBFS\s+TPK:/

/**
 * Reads one line of the `ebur128=peak=true` filter's ten-times-a-second log:
 *
 * `t: 3.99  TARGET:-23 LUFS  M: -21.1 S: -21.1  I: -21.1 LUFS  LRA: 0.0 LU  FTPK: -21.1 -21.1 dBFS  TPK: -20.3 -20.3 dBFS`
 *
 * Returns undefined for any other line.
 */
export function parseLoudnessLine(line: string): AudioLevels | undefined {
  const m = LOUDNESS_LINE.exec(line)
  if (!m) return undefined
  return {
    momentary: level(m[1]),
    shortTerm: level(m[2]),
    // The integrated value starts at the gate (−70) before anything has been measured.
    integrated: Number(m[3]) <= -70 ? null : level(m[3]),
    range: level(m[4]),
    peaks: m[5]!.trim().split(/\s+/).map(level)
  }
}
