import { expect, it } from 'vitest'
import { binaries } from './harness'
import { audioPulse, measureSync, videoPulse } from './sync'

it.each([0, 155, -115])('measures a known signed audio offset of %i ms', async (offset) => {
  // Real filters and the same probe as a rehearsal. One frame of picture
  // quantisation (29.97 fps) plus one 10 ms audio window.
  const result = await measureSync(binaries.ffmpeg!, [
    '-f',
    'lavfi',
    '-i',
    `color=red:s=160x90:r=30000/1001:d=7,${videoPulse}`,
    '-itsoffset',
    String(offset / 1000),
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=48000:duration=7,${audioPulse}`
  ])
  expect(result.markers).toBeGreaterThanOrEqual(3)
  expect(result.minMs).toBeGreaterThanOrEqual(offset - 44)
  expect(result.maxMs).toBeLessThanOrEqual(offset + 44)
})
