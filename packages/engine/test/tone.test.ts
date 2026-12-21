import { expect, it } from 'vitest'
import { identifyTone, ToneContinuity } from './tone'

function samples(...hz: number[]): Buffer {
  const b = Buffer.alloc(16000)
  for (let i = 0; i < b.length / 2; i++) {
    const value = hz.reduce((n, f) => n + Math.sin((i * 2 * Math.PI * f) / 8000), 0)
    b.writeInt16LE(Math.round(3000 * value), 2 * i)
  }
  return b
}

it.each([440, 880, 1000, 1320])('detects a %i Hz reference with a missing audio frame', (hz) => {
  const sound = samples(hz)
  sound.fill(0, 0, 400)
  expect(identifyTone(sound)).toBe(hz)
})
it('finds a short dropout across two windows that still identify the right tone', () => {
  const meter = new ToneContinuity()
  const sound = samples(440)
  meter.add(sound)
  expect(meter.peakQuietMs).toBeLessThan(1)
  expect(meter.lastDbfs).toBe(-24)
  // Across the 500 ms boundary, 240 samples at 8 kHz.
  sound.fill(0, 7760, 8240)
  for (const window of [sound.subarray(0, 8000), sound.subarray(8000)]) {
    expect(identifyTone(window)).toBe(440)
    meter.add(window)
  }
  expect(meter.peakQuietMs).toBeGreaterThanOrEqual(30)
  expect(meter.peakQuietMs).toBeLessThan(31)
  meter.add(samples(440))
  expect(meter.peakQuietMs).toBeGreaterThanOrEqual(30)
  meter.add(samples())
  expect(meter.peakQuietMs).toBe(1000)
  expect(meter.lastDbfs).toBe(-96)
})

it('rejects silence, a different frequency, a tie and truncated sound', () => {
  expect(identifyTone(samples())).toBeNaN()
  expect(identifyTone(samples(730))).toBeNaN()
  expect(identifyTone(samples(440, 880))).toBeNaN()
  expect(identifyTone(samples(440).subarray(0, 200))).toBeNaN()
})
