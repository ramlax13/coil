import { expect, it } from 'vitest'
import { identifyTone } from './tone'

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
it('rejects silence, a different frequency, a tie and truncated sound', () => {
  expect(identifyTone(samples())).toBeNaN()
  expect(identifyTone(samples(730))).toBeNaN()
  expect(identifyTone(samples(440, 880))).toBeNaN()
  expect(identifyTone(samples(440).subarray(0, 200))).toBeNaN()
})
