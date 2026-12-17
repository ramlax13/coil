import type { EngineSnapshot, NodeHealth, PlanDiff, WorkerStats } from '@coil/schema'

export interface HealthLook {
  label: string
  /** Tailwind classes for the status dot and its text. */
  dot: string
  text: string
  pulse: boolean
}

const LOOKS: Record<NodeHealth['state'], HealthLook> = {
  idle: { label: 'Idle', dot: 'bg-slate-600', text: 'text-slate-400', pulse: false },
  waiting: { label: 'Waiting', dot: 'bg-amber-400', text: 'text-amber-300', pulse: true },
  starting: { label: 'Starting', dot: 'bg-sky-400', text: 'text-sky-300', pulse: true },
  running: { label: 'Live', dot: 'bg-emerald-400', text: 'text-emerald-300', pulse: false },
  degraded: { label: 'Struggling', dot: 'bg-amber-400', text: 'text-amber-300', pulse: false },
  backoff: { label: 'Retrying', dot: 'bg-red-400', text: 'text-red-300', pulse: true },
  failed: { label: 'Failed', dot: 'bg-red-500', text: 'text-red-300', pulse: false },
  completed: { label: 'Finished', dot: 'bg-slate-400', text: 'text-slate-300', pulse: false },
  stopping: { label: 'Stopping', dot: 'bg-slate-400', text: 'text-slate-300', pulse: true },
  stopped: { label: 'Stopped', dot: 'bg-slate-600', text: 'text-slate-400', pulse: false }
}

const OFF: HealthLook = { label: 'Off', dot: 'bg-slate-600', text: 'text-slate-400', pulse: false }

/** How a block's state is drawn. A block that was switched off is "Off", not a failure of any kind. */
export const lookOf = (state: NodeHealth['state'] | undefined, off?: NodeHealth['off']): HealthLook =>
  off ? OFF : LOOKS[state ?? 'idle']

/** A switch doing its job on backup is distinct from a worker falling behind real time. */
export function nodeLook(health?: NodeHealth): HealthLook {
  const look = lookOf(health?.state, health?.off)
  if (
    health?.state === 'running' &&
    !health.off &&
    health.selection?.active === 'main' &&
    health.selection.mainReady
  )
    return { ...look, label: 'On main' }
  return health?.state === 'degraded' &&
    !health.off &&
    health.selection?.active === 'backup' &&
    health.selection.backupReady
    ? { ...look, label: 'On backup' }
    : look
}

/** Ids of the outputs that are waiting to be started, in a pipeline that is running. */
export function heldOutputs(
  snapshot: EngineSnapshot | null,
  isOutput: (nodeId: string) => boolean
): string[] {
  if (!snapshot || snapshot.status === 'idle') return []
  if (snapshot.outputs)
    return snapshot.outputs
      .filter((o) => o.state === 'held')
      .map((o) => o.nodeId)
      .sort()
  return Object.values(snapshot.nodes)
    .filter((h) => h.off === 'self' && isOutput(h.nodeId))
    .map((h) => h.nodeId)
    .sort()
}

/** "30 fps · 4500 kbps": the two numbers worth showing on a block. */
export function statsLine(stats: WorkerStats | undefined): string {
  if (!stats) return ''
  const parts: string[] = []
  if (stats.fps !== undefined && stats.fps > 0) parts.push(`${Math.round(stats.fps)} fps`)
  if (stats.bitrateKbps !== undefined && stats.bitrateKbps > 0)
    parts.push(`${Math.round(stats.bitrateKbps)} kbps`)
  return parts.join(' · ')
}

export function duration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0
    ? `${h}h ${String(m).padStart(2, '0')}m`
    : m > 0
      ? `${m}m ${String(s).padStart(2, '0')}s`
      : `${s}s`
}

/** Does applying this diff change anything that is running? */
export const hasChanges = (diff: PlanDiff | undefined): boolean =>
  !!diff &&
  (diff.documentChanged === true ||
    diff.start.length > 0 ||
    diff.stop.length > 0 ||
    diff.restart.length > 0 ||
    diff.hub.addPaths.length > 0 ||
    diff.hub.removePaths.length > 0 ||
    diff.hub.changePaths.length > 0 ||
    diff.hub.listenersChange ||
    (diff.switches?.length ?? 0) > 0 ||
    (diff.settings?.length ?? 0) > 0)

/** One reading of a block's throughput, kept for the history graph. */
export interface Sample {
  at: number
  kbps: number
}
export type History = Record<string, Sample[]>

/** About five minutes at the engine's one-per-second stats tick. */
export const HISTORY_SAMPLES = 300

/**
 * Add a snapshot's bitrates to the per-block history. A block that is not passing media right now
 * records zero, so a restart shows up as a dip instead of a gap that is easy to miss. When the
 * pipeline is idle the history is dropped: the next run starts a fresh graph.
 */
export function appendHistory(history: History, snapshot: EngineSnapshot, at: number): History {
  if (snapshot.status === 'idle') return Object.keys(history).length === 0 ? history : {}
  const next = Object.create(null) as History
  for (const [nodeId, health] of Object.entries(snapshot.nodes)) {
    const flowing = health.state === 'running' || health.state === 'degraded'
    const kbps = flowing ? (health.stats?.bitrateKbps ?? 0) : 0
    const previous = Object.hasOwn(history, nodeId) ? history[nodeId]! : []
    // Blocks that never report a bitrate (some outputs) get no graph rather than a flat line at zero.
    if (previous.length === 0 && kbps === 0) continue
    const last = previous[previous.length - 1]
    // Several snapshots can land in one second; one reading per second is plenty.
    if (last && at - last.at < 900) {
      next[nodeId] = previous
      continue
    }
    next[nodeId] = [...previous, { at, kbps }].slice(-HISTORY_SAMPLES)
  }
  return next
}

/** Points for an SVG polyline that draws `values` across a box, scaled so the largest value touches the top. */
export function sparkline(values: number[], width: number, height: number): string {
  if (values.length < 2) return ''
  const max = Math.max(...values, 1)
  const step = width / (values.length - 1)
  return values
    .map((v, i) => `${(i * step).toFixed(1)},${(height - (v / max) * (height - 2) - 1).toFixed(1)}`)
    .join(' ')
}

/** Where a level in dBFS sits on a meter that runs from `floor` to 0, as a fraction from 0 to 1. */
export function meterFraction(db: number | null | undefined, floor = -60): number {
  if (db === null || db === undefined) return 0
  return Math.min(1, Math.max(0, (db - floor) / -floor))
}

/** "−21.1", with a real minus sign, or a dash when there is nothing to measure. */
export function formatLevel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '–'
  return value.toFixed(1).replace('-', '−')
}
