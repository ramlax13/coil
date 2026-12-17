import { describe, expect, it } from 'vitest'
import { observeFlow, signalOf } from './flow'
import type { PathFlow } from './flow'

const observe = (last: PathFlow | undefined, bytes: number, ms: number, online = true) =>
  observeFlow(last, { bytesReceived: bytes, online }, ms)
const signal = (flow: PathFlow) => signalOf('main', new Map([['main', flow]]), new Map(), 2000)

describe('media movement measured at the hub', () => {
  it('counts frozen bytes as loss at the hold time, even when the connection stays online', () => {
    const first = observe(undefined, 100, 0)
    const moving = observe(first, 10100, 500)
    expect(moving.kbps).toBe(160)
    const slow = observe(moving, 10100, 2499)
    expect(signal(slow)).toEqual({ flowing: true, stalled: false, quietMs: 1999 })
    const stuck = observe(slow, 10100, 2500)
    expect(signal(stuck)).toEqual({ flowing: false, stalled: true, quietMs: 2000 })
    const gone = observe(stuck, 0, 4000, false)
    expect(signal(gone)).toEqual({ flowing: false, stalled: false, quietMs: 3500 })
    const back = observe(gone, 1, 5000)
    expect(signal(back)).toEqual({ flowing: true, stalled: false, quietMs: 0 })
  })
  it('does not mistake an empty connection for an available standby', () => {
    expect(signal(observe(undefined, 0, 1000)).flowing).toBe(false)
  })
  it('resets accumulated loss when media moves, including a counter reset or changed publisher', () => {
    const slow = observe(observe(undefined, 100, 0), 100, 1900)
    expect(signal(observe(slow, 101, 2200)).quietMs).toBe(0)
    expect(signal(observe(slow, 42, 2200)).quietMs).toBe(0)
  })
  it('does not treat an upstream encoder relaying its source fallback as a healthy feed', () => {
    const flows = new Map([
      ['camera', observe(undefined, 0, 0, false)],
      ['encoder', observe(undefined, 800, 0)]
    ])
    expect(signalOf('encoder', flows, new Map([['encoder', 'camera']]), 2000).flowing).toBe(false)
    flows.set('camera', observe(undefined, 1, 1000))
    expect(signalOf('encoder', flows, new Map([['encoder', 'camera']]), 2000).flowing).toBe(true)
  })
})
