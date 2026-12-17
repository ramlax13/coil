import type { HubPathState } from './api'

/** A hub path may still have a publisher long after the last packet arrived. Only successful hub
 * samples count. Time is monotonic, so a system clock correction cannot trigger a switch. */
export interface PathFlow {
  at: number
  bytes: number
  online: boolean
  kbps: number
  quietMs: number
}

export function observeFlow(
  last: PathFlow | undefined,
  sample: Pick<HubPathState, 'online' | 'bytesReceived'>,
  at: number
): PathFlow {
  const { online, bytesReceived: bytes } = sample
  const elapsed = last ? Math.max(0, at - last.at) : 0
  const continuous = last?.online && online && bytes >= last.bytes
  const kbps = continuous && elapsed ? Math.round(((bytes - last.bytes) * 8) / elapsed) : 0
  // When a publisher times out, do not start the loss timer again at disconnect.
  const unchanged = last && (!online || (continuous && last.bytes === bytes))
  return { at, bytes, online, kbps, quietMs: unchanged ? last.quietMs + elapsed : 0 }
}

export interface Signal {
  flowing: boolean
  /** An attached publisher has not delivered bytes for at least the configured hold. */
  stalled: boolean
  /** Time already spent without packets before the transport reports it closed. */
  quietMs: number
}

/** Follow the actual selected lineage, including a switch fed by an encoder playing a source slate. */
export function signalOf(
  path: string,
  flows: ReadonlyMap<string, PathFlow>,
  upstream: ReadonlyMap<string, string>,
  holdMs: number
): Signal {
  let quietMs = 0
  let flowing = true
  let stalled = false
  const seen = new Set<string>()
  let name: string | undefined = path
  while (name && !seen.has(name)) {
    seen.add(name)
    const sample = flows.get(name)
    if (!sample?.online || !sample.bytes) flowing = false
    if (sample?.online && sample.quietMs >= holdMs) stalled = true
    quietMs = Math.max(quietMs, sample?.quietMs ?? 0)
    name = upstream.get(name)
  }
  return { flowing: flowing && !stalled, stalled, quietMs }
}
