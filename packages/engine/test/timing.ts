/**
 * A small timing check for the known single-program lab mux. PCR is measured in the transport
 * stream, not against the arrival times of UDP datagrams. This is not a conformance analyser.
 */
const wrap = 2 ** 33
const signed = (left: number, right: number) => {
  const d = left - right
  return d < -wrap / 2 ? d + wrap : d > wrap / 2 ? d - wrap : d
}

export class TimestampSeries {
  private last?: number
  count = 0
  backwards = 0
  repeated = 0
  maxStepMs = 0
  resets = 0

  reset() {
    delete this.last
    this.resets++
  }

  /** Ticks on the 90 kHz clock. PCR includes the fractional extension. */
  push(ticks: number) {
    if (this.last !== undefined) {
      const step = signed(ticks, this.last)
      if (step < 0) this.backwards++
      else if (!step) this.repeated++
      else this.maxStepMs = Math.max(this.maxStepMs, Math.round((step / 90) * 1000) / 1000)
    }
    this.last = ticks
    this.count++
  }

  summary() {
    const { count, backwards, repeated, maxStepMs, resets } = this
    return { count, backwards, repeated, maxStepMs, resets }
  }
}

const readTime = (b: Buffer, p: number) =>
  ((b[p]! >> 1) & 7) * 2 ** 30 + (b.readUInt16BE(p + 1) >> 1) * 2 ** 15 + (b.readUInt16BE(p + 3) >> 1)

export class ProgramTiming {
  readonly pcr = new TimestampSeries()
  readonly audio = new TimestampSeries()
  readonly video = new TimestampSeries()
  invalid = 0
  constructor(
    readonly videoPid: number,
    readonly audioPid: number
  ) {}

  packet(b: Buffer, offset: number, pid: number) {
    if (pid !== this.videoPid && pid !== this.audioPid) return
    const clock = pid === this.videoPid ? this.video : this.audio
    const flags = b[offset + 3]!
    const end = offset + 188
    let p = offset + 4
    if (flags & 0x20) {
      const length = b[p]!
      if (p + 1 + length > end) {
        this.invalid++
        return
      }
      const bits = length ? b[p + 1]! : 0
      if (bits & 0x80) {
        clock.reset()
        if (pid === this.videoPid) this.pcr.reset()
      }
      if (bits & 0x10) {
        if (length < 7 || pid !== this.videoPid) {
          this.invalid++
          return
        }
        const base = b.readUInt32BE(p + 2) * 2 + (b[p + 6]! >> 7)
        const ext = (b[p + 6]! & 1) * 256 + b[p + 7]!
        if (ext >= 300) {
          this.invalid++
          return
        }
        this.pcr.push(base + ext / 300)
      }
      p += length + 1
    }
    if (!(flags & 0x10) || !(b[offset + 1]! & 0x40)) return
    // These FFmpeg H.264 and AAC PES starts always contain a timestamp in the first TS packet.
    if (p + 14 > end || b.readUIntBE(p, 3) !== 1) {
      this.invalid++
      return
    }
    const stamp = b[p + 7]! & 0xc0
    if (!(stamp & 0x80)) {
      this.invalid++
      return
    }
    // B pictures can be presented out of decoding order. Check DTS when present.
    const index = p + (stamp === 0xc0 ? 14 : 9)
    if (
      index + 5 > end ||
      p + 9 + b[p + 8]! < index + 5 ||
      !(b[index]! & b[index + 2]! & b[index + 4]! & 1)
    ) {
      this.invalid++
      return
    }
    clock.push(readTime(b, index))
  }

  summary() {
    return {
      pcr: this.pcr.summary(),
      video: this.video.summary(),
      audio: this.audio.summary(),
      invalid: this.invalid
    }
  }
}
