/** Analyse 8 kHz mono signed 16-bit PCM. Average power over independent 100 ms windows to tolerate
 * real-time resampling, padding and discontinuities. Every fixture frequency has an integral
 * number of cycles per window. A tie, low level or a weak match returns NaN. */
const sampleRate = 8000
const windowSize = sampleRate / 10
const tones = [440, 880, 1000, 1320].map((hz) => ({
  hz,
  coefficient: 2 * Math.cos((2 * Math.PI * hz) / sampleRate)
}))

// The half-second tone detector can still identify a note containing a dropout.
// This separate test applies only to our continuous synthetic reference tones.
export const maxQuietMs = 20

export class ToneContinuity {
  private run = 0
  private longest = 0
  lastDbfs = -96

  /** Whole signed 16-bit samples. Keep the run across decoder windows. */
  add(pcm: Buffer) {
    let power = 0
    for (let i = 0; i < pcm.length; i += 2) {
      const value = pcm.readInt16LE(i)
      // Below approximately -69 dBFS. Ordinary zero crossings last a few samples.
      this.run = Math.abs(value) < 12 ? this.run + 1 : 0
      this.longest = Math.max(this.longest, this.run)
      power += value * value
    }
    const rms = Math.sqrt(power / (pcm.length / 2)) / 32768
    this.lastDbfs = rms ? Math.max(-96, Math.round(20 * Math.log10(rms))) : -96
  }

  get peakQuietMs() {
    return (this.longest * 1000) / sampleRate
  }
}

export function identifyTone(pcm: Buffer): number {
  const windows = Math.floor(pcm.length / 2 / windowSize)
  if (windows < 3) return NaN
  const levels = tones
    .map(({ hz, coefficient }) => {
      let power = 0
      for (let w = 0; w < windows; w++) {
        // Goertzel recurrence for this frequency bin.
        let previous = 0
        let older = 0
        for (let i = 0; i < windowSize; i++) {
          const sample = pcm.readInt16LE(2 * (w * windowSize + i)) / 32768
          const value = sample + coefficient * previous - older
          older = previous
          previous = value
        }
        power += previous ** 2 + older ** 2 - coefficient * older * previous
      }
      return { hz, power: (2 * power) / (windows * windowSize ** 2) }
    })
    .sort((a, b) => b.power - a.power)
  const best = levels[0]!
  // Above -60 dBFS, at least 12 dB above every other candidate.
  return best.power > 1e-6 && best.power >= levels[1]!.power * 10 ** 1.2 ? best.hz : NaN
}
