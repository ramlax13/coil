import { it, expect } from 'vitest'
import { TimestampSeries, ProgramTiming } from './timing'

it('counts real regressions but allows 33-bit wrap and signalled discontinuities', () => {
  const s = new TimestampSeries()
  s.push(2 ** 33 - 9000)
  s.push(0)
  expect(s.summary()).toMatchObject({ backwards: 0, maxStepMs: 100 })
  s.push(50)
  s.push(20)
  s.reset()
  s.push(0)
  expect(s.summary()).toMatchObject({ backwards: 1, resets: 1 })
})

it('reads the high bit, PCR extension and DTS when presentation order differs', () => {
  const t = new ProgramTiming(481, 482)
  const pkt = Buffer.alloc(188)
  pkt[1] = 0x40
  pkt[3] = 0x30
  pkt[4] = 7
  pkt[5] = 0x10
  pkt.writeUInt32BE(0xffffffff, 6)
  pkt[10] = 0xff
  pkt[11] = 43
  pkt[14] = 1
  pkt[19] = 0xc0
  pkt[20] = 10
  pkt.set([0x31, 0, 1, 0, 21, 0x11, 0, 1, 0, 3], 21)
  t.packet(pkt, 0, 481)
  pkt.fill(0, 6, 12)
  pkt[25] = 5
  pkt[30] = 9
  t.packet(pkt, 0, 481)
  expect(t.summary()).toMatchObject({
    invalid: 0,
    pcr: { count: 2, backwards: 0 },
    video: { count: 2, backwards: 0 },
    audio: { count: 0 }
  })
  pkt[4] = 182
  t.packet(pkt, 0, 481)
  expect(t.invalid).toBe(1)
})
