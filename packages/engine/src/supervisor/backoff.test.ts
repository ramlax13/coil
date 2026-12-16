import { describe, expect, it } from 'vitest'
import { backoffDelay, DEFAULT_BACKOFF } from './backoff'

describe('backoffDelay', () => {
  const noJitter = () => 0.5

  it('doubles from the base up to the cap', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffDelay(n, DEFAULT_BACKOFF, noJitter))
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000])
  })

  it('keeps the first retry within the 2 second target even with maximum jitter', () => {
    expect(backoffDelay(1, DEFAULT_BACKOFF, () => 1)).toBeLessThanOrEqual(2000)
    expect(backoffDelay(1, DEFAULT_BACKOFF, () => 0)).toBeGreaterThanOrEqual(500)
  })

  it('never exceeds the cap, jitter included', () => {
    for (let attempt = 1; attempt < 40; attempt++) {
      expect(backoffDelay(attempt, DEFAULT_BACKOFF, () => 1)).toBeLessThanOrEqual(DEFAULT_BACKOFF.capMs)
    }
  })

  it('spreads retries so workers do not all return at once', () => {
    const low = backoffDelay(3, DEFAULT_BACKOFF, () => 0)
    const high = backoffDelay(3, DEFAULT_BACKOFF, () => 1)
    expect(low).toBe(3200)
    expect(high).toBe(4800)
  })
})
