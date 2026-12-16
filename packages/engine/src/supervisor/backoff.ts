export interface BackoffOptions {
  baseMs: number
  capMs: number
  /** Fraction of the delay to randomize by, in both directions. 0.2 means ±20%. */
  jitter: number
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 1000, capMs: 30_000, jitter: 0.2 }

/**
 * Delay before retry number `attempt` (1-based): doubles each time up to the
 * cap, with jitter so that many workers knocked over by one event (a hub
 * restart) do not all come back in the same instant.
 */
export function backoffDelay(
  attempt: number,
  options: BackoffOptions = DEFAULT_BACKOFF,
  random: () => number = Math.random
): number {
  const exponent = Math.min(Math.max(attempt, 1) - 1, 30)
  const raw = Math.min(options.capMs, options.baseMs * 2 ** exponent)
  const spread = (random() * 2 - 1) * options.jitter
  return Math.round(Math.min(options.capMs, raw * (1 + spread)))
}
