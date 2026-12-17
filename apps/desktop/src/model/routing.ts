import type { EngineSnapshot, NodeHealth, PlanReply } from '@coil/schema'
import type { Edge } from '@xyflow/react'

import { hasChanges } from './health'

interface CanvasRun {
  connected: boolean
  meta: { id: string }
  snapshot: Pick<EngineSnapshot, 'status' | 'planId' | 'docId'> | null
  plan: Pick<PlanReply, 'planId' | 'diff'> | null
}

/** A document can reuse every block ID of a different pipeline. Telemetry alone can't identify it. */
export function reviewedPlan({ connected, snapshot, plan }: CanvasRun): boolean {
  return connected && !!snapshot?.planId && snapshot.planId === plan?.planId
}

/** Only the applied graph can show live routes or control the individual workers it represents. */
export function appliedCanvas(s: CanvasRun): boolean {
  return (
    reviewedPlan(s) &&
    s.snapshot?.status === 'running' &&
    s.snapshot.docId === s.meta.id &&
    !!s.plan?.diff &&
    !hasChanges(s.plan.diff)
  )
}

function active(n: NodeHealth | undefined): boolean {
  if (!n || n.off || (n.state !== 'running' && n.state !== 'degraded')) return false
  if (n.selection) return n.selection.active === 'main' ? n.selection.mainReady : n.selection.backupReady
  return n.state === 'running'
}

/** Both sources can be healthy. Animate only the selected and available input of a switch. */
export function routeClass(
  edge: Pick<Edge, 'source' | 'target' | 'targetHandle'>,
  nodes: EngineSnapshot['nodes']
) {
  const from = nodes[edge.source]
  const to = nodes[edge.target]
  if (!active(from) || !active(to)) return ''
  if (to?.selection && edge.targetHandle !== to.selection.active) return ''
  return from?.selection?.active === 'backup' || to?.selection?.active === 'backup' ? 'live backup' : 'live'
}
