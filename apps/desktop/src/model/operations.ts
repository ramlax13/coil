import type { EngineSnapshot, OutputHealth, WorkerSnapshot } from '@coil/schema'
import { version } from '../../package.json'

/** Only sender-side evidence. An active UDP sender in particular cannot confirm receipt. */
export function outputLabel(output: OutputHealth): string {
  switch (output.state) {
    case 'running':
      return output.kind === 'listener' ? 'Ready' : output.kind === 'record' ? 'Writing' : 'Sending'
    case 'backup':
      return output.backupSource && output.backupServer
        ? 'Backup feed and server'
        : output.backupServer
          ? 'Backup server'
          : 'Backup feed'
    case 'fallback':
      return 'Fallback slate'
    case 'held':
      return 'Held'
    case 'disabled':
      return 'Upstream off'
    case 'impaired':
      return 'Below real time'
    case 'sourceFault':
      return 'Check source'
    case 'stalled':
      return 'No progress'
    case 'waiting':
      return 'Waiting'
    case 'starting':
      return 'Starting'
    case 'retrying':
      return 'Retrying'
    case 'unknown':
      return 'Unconfirmed'
  }
}

export const isActive = (o: OutputHealth) => o.state !== 'held' && o.state !== 'disabled'

export function outputTone(output: OutputHealth): 'good' | 'neutral' | 'warning' | 'danger' {
  switch (output.state) {
    case 'running':
      return 'good'
    case 'held':
    case 'disabled':
      return 'neutral'
    case 'stalled':
    case 'retrying':
    case 'sourceFault':
    case 'fallback':
      return 'danger'
    default:
      return 'warning'
  }
}

/** The headline is deliberately independent of the draft that's currently open in the editor. */
export function headline(snapshot: EngineSnapshot | null): string {
  if (snapshot?.status !== 'running') return ''
  const outputs = snapshot.outputs ?? []
  const active = outputs.filter(isActive)
  if (snapshot.hub && snapshot.hub.state !== 'running') return 'Hub unavailable'
  if (active.some((o) => o.state === 'retrying' || o.state === 'stalled')) return 'Output trouble'
  if (active.some((o) => o.state === 'fallback')) return 'On fallback'
  if (active.some((o) => o.state === 'unknown')) return 'Status unconfirmed'
  if (active.some((o) => o.state === 'sourceFault')) return 'Check source'
  if (Object.values(snapshot.nodes).some((n) => n.alarms?.length)) return 'Stream alarm'
  if (active.some((o) => o.state === 'impaired')) return 'Below real time'
  if (active.some((o) => o.state === 'waiting' || o.state === 'starting')) return 'Waiting for output'
  if (active.some((o) => o.state === 'backup')) return 'On backup'
  // A switch can feed only a passive alarm, as in the local rehearsal.
  if (!outputs.length && Object.values(snapshot.nodes).some((n) => n.selection?.active === 'backup'))
    return Object.values(snapshot.nodes).some(
      (n) => n.selection?.active === 'backup' && !n.selection.backupReady
    )
      ? 'Backup unavailable'
      : 'On backup'
  if (Object.values(snapshot.nodes).some((n) => n.selection?.active === 'main' && !n.selection.backupReady))
    return 'Backup unavailable'
  if (!active.length && outputs.length) return snapshot.outputsHeld ? 'Preview' : 'Outputs off'
  return 'Running'
}

function workerData(w: WorkerSnapshot) {
  const s = w.stats
  return {
    kind: w.kind,
    state: w.state,
    restarts: w.restarts,
    exitReason: w.lastExit?.reason,
    exitCode: w.lastExit?.code,
    stats: s
      ? {
          outTimeMs: s.outTimeMs,
          progressAgeMs: s.progressAgeMs,
          bitrateKbps: s.bitrateKbps,
          fps: s.fps,
          videoFrames: s.videoFrames,
          speed: s.speed,
          dropFrames: s.dropFrames,
          dupFrames: s.dupFrames,
          driftMs: s.driftMs
        }
      : undefined
  }
}

/**
 * Allowlist the report. Never spread raw snapshots, plans, names, IDs, exit messages, paths or logs
 * into a download. Use row numbers so engineers can correlate outputs, processes and incidents.
 */
export function diagnosticsReport(snapshot: EngineSnapshot, connected: boolean, at = new Date()) {
  const workers = [...(snapshot.hub ? [snapshot.hub] : []), ...snapshot.workers]
  const outputs = snapshot.outputs ?? []
  const numberOf = (id?: string) => {
    const i = workers.findIndex((w) => w.id === id)
    return i >= 0 ? i + 1 : undefined
  }
  return {
    format: 'coil-diagnostics-v1',
    version,
    generatedAt: at.toISOString(),
    connected,
    status: snapshot.status,
    outputs: outputs.map((o, i) => ({
      number: i + 1,
      worker: numberOf(snapshot.nodes[o.nodeId]?.workerId),
      kind: o.kind,
      state: o.state,
      backupSource: o.backupSource,
      backupServer: o.backupServer
    })),
    switches: Object.values(snapshot.nodes).flatMap((n) =>
      n.selection
        ? [
            {
              active: n.selection.active,
              mode: n.selection.mode,
              mainReady: n.selection.mainReady,
              backupReady: n.selection.backupReady
            }
          ]
        : []
    ),
    workers: workers.map((w, i) => ({ number: i + 1, ...workerData(w) })),
    incidents: (snapshot.incidents ?? []).map((event) => ({
      at: new Date(event.at).toISOString(),
      severity: event.severity,
      kind: event.kind,
      worker: numberOf(event.workerId),
      outputs: outputs.flatMap((o, i) => (event.nodeIds?.includes(o.nodeId) ? [i + 1] : []))
    })),
    diagnosticCounts: {
      errors: snapshot.diagnostics.filter((d) => d.severity === 'error').length,
      warnings: snapshot.diagnostics.filter((d) => d.severity === 'warning').length
    }
  }
}
