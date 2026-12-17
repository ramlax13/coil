/** Analyse 8 kHz mono signed 16-bit PCM. Average power over independent 100 ms windows to tolerate
 * real-time resampling, padding and discontinuities. Every fixture frequency has an integral
 * number of cycles per window. A tie, low level or a weak match returns NaN. */
const sampleRate = 8000
const windowSize = sampleRate / 10
const tones = [440, 880, 1000, 1320].map((hz) => ({
  hz,
  coefficient: 2 * Math.cos((2 * Math.PI * hz) / sampleRate)
}))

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
