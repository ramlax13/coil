import { z } from 'zod'

/**
 * Live preview: what a UI receives when it watches one block. A preview is a
 * stream of small JPEG pictures, audio level readings and status changes, all
 * measured by the engine (not by the UI's own decoder), so the same numbers
 * are available to any client.
 */

export const AudioLevelsSchema = z.object({
  /** Loudness over the last 400 ms, in LUFS. Null while there is not enough sound to measure. */
  momentary: z.number().nullable(),
  /** Loudness over the last 3 seconds, in LUFS. */
  shortTerm: z.number().nullable(),
  /** Loudness since the preview started, in LUFS. */
  integrated: z.number().nullable(),
  /** Loudness range, in LU. */
  range: z.number().nullable(),
  /** True peak of each channel over the last 100 ms, in dBFS. Null for digital silence. */
  peaks: z.array(z.number().nullable())
})
export type AudioLevels = z.infer<typeof AudioLevelsSchema>

export const PreviewStatusSchema = z.object({
  /**
   * - `idle`: nothing is running, or this block is not part of what is running.
   * - `waiting`: the stream this block carries has not started yet.
   * - `starting`: connecting to the stream.
   * - `live`: pictures are arriving.
   */
  state: z.enum(['idle', 'waiting', 'starting', 'live']),
  /** Why, in words for the UI. */
  detail: z.string().optional(),
  /** The block whose stream is shown, when that is not the block that was asked for. */
  shows: z.string().optional()
})
export type PreviewStatus = z.infer<typeof PreviewStatusSchema>

export type PreviewMessage =
  | { type: 'frame'; jpeg: Uint8Array }
  | { type: 'levels'; levels: AudioLevels }
  | { type: 'status'; status: PreviewStatus }

/** Receives a preview. Implemented by a transport (HTTP stream, IPC port) or directly by a test. */
export interface PreviewSink {
  frame(jpeg: Uint8Array): void
  levels(levels: AudioLevels): void
  status(status: PreviewStatus): void
}

// Wire format for byte-stream transports: one byte of kind, four bytes of big-endian length, payload.
// Pictures go as raw JPEG rather than base64 inside JSON, which would cost a third more and a copy.
const KIND_FRAME = 1
const KIND_JSON = 2
const HEADER_BYTES = 5
/** Larger than any preview picture; a length beyond it means the stream is corrupt. */
const MAX_PAYLOAD_BYTES = 8 << 20

export function encodePreviewMessage(message: PreviewMessage): Uint8Array {
  const payload = message.type === 'frame' ? message.jpeg : new TextEncoder().encode(JSON.stringify(message))
  const out = new Uint8Array(HEADER_BYTES + payload.length)
  out[0] = message.type === 'frame' ? KIND_FRAME : KIND_JSON
  new DataView(out.buffer).setUint32(1, payload.length)
  out.set(payload, HEADER_BYTES)
  return out
}

/** Reassembles preview messages from a byte stream that arrives in arbitrary chunks. */
export class PreviewDecoder {
  private buffer = new Uint8Array(0)

  constructor(private readonly onMessage: (message: PreviewMessage) => void) {}

  push(chunk: Uint8Array): void {
    const joined = new Uint8Array(this.buffer.length + chunk.length)
    joined.set(this.buffer)
    joined.set(chunk, this.buffer.length)
    this.buffer = joined
    for (;;) {
      if (this.buffer.length < HEADER_BYTES) return
      const kind = this.buffer[0]
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset).getUint32(1)
      if ((kind !== KIND_FRAME && kind !== KIND_JSON) || length > MAX_PAYLOAD_BYTES)
        throw new Error('corrupt preview stream')
      if (this.buffer.length < HEADER_BYTES + length) return
      const payload = this.buffer.slice(HEADER_BYTES, HEADER_BYTES + length)
      this.buffer = this.buffer.slice(HEADER_BYTES + length)
      if (kind === KIND_FRAME) {
        this.onMessage({ type: 'frame', jpeg: payload })
        continue
      }
      const parsed = JSON.parse(new TextDecoder().decode(payload)) as { type?: unknown }
      if (parsed.type === 'levels') {
        this.onMessage({
          type: 'levels',
          levels: AudioLevelsSchema.parse((parsed as { levels: unknown }).levels)
        })
      } else if (parsed.type === 'status') {
        this.onMessage({
          type: 'status',
          status: PreviewStatusSchema.parse((parsed as { status: unknown }).status)
        })
      }
    }
  }
}
