import { expect, it } from 'vitest'
import { alignment, checkAlignment } from './sync'

function signal(...edges: number[]) {
  const points = []
  for (let ms = 0; ms <= 6400; ms += 10)
    points.push({ ms, high: edges.filter((t) => t <= ms).length % 2 === 1 })
  return points
}
it('preserves the direction of skew, ignores a one-sample glitch and honours a partial first pulse', () => {
  const p = signal(50, 1050, 3050, 4050, 6050)
  const a = signal(-100, 900, 2980, 3980, 5980)
  a[20]!.high = false
  expect(alignment(p, a)).toEqual({ markers: 4, minMs: -150, maxMs: -70 })
})
it('rejects silence, a missing middle and ambiguous matches', () => {
  const p = signal(300, 1300, 3300, 4300, 6300)
  expect(() => alignment(p, signal())).toThrow()
  expect(() => alignment(p, signal(300, 1300, 6300))).toThrow()
  expect(() => alignment(p, signal(300, 700, 900, 1300, 3300, 4300, 6300))).toThrow()
})

it('accepts the lab boundary and flags missing markers, leads and delays beyond it', () => {
  const sample = { markers: 3, minMs: -100, maxMs: 100 }
  expect(() => checkAlignment(sample, 'udp')).not.toThrow()
  expect(() => checkAlignment(undefined, 'rtmp')).toThrow(/rtmp/)
  expect(() => checkAlignment({ ...sample, minMs: -101 }, 'srt')).toThrow(/srt/)
  expect(() => checkAlignment({ ...sample, maxMs: 101 }, 'udp')).toThrow(/udp/)
})
