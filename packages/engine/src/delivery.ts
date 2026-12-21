import { getBlock } from '@coil/blocks'
import type { NodeHealth, OutputHealth, PipelineDoc, RunPlan, WorkerPlan } from '@coil/schema'
import type { PathFlow } from './hub/flow'

export interface DeliveryContext {
  doc: PipelineDoc
  plan: RunPlan
  nodes: Readonly<Record<string, NodeHealth>>
  flows: ReadonlyMap<string, PathFlow>
  fresh: boolean
  backupSwitch: (nodeId: string) => boolean
  backupServers: ReadonlySet<string>
  sourceQuietMs: number
}

/**
 * A running process is not proof that it carries a live source. Walk each selected branch back
 * through the encoders to its publisher. Never infer a receiver acknowledgement from local state.
 */
export function deliveryOf(ctx: DeliveryContext): OutputHealth[] {
  const byPath = new Map(ctx.plan.hubPaths.map((p) => [p.name, p]))
  const publishers = new Map(ctx.plan.workers.filter((w) => w.writes).map((w) => [w.writes, w]))
  const writers = new Map(
    ctx.plan.workers.filter((w) => w.kind === 'egress').map((w) => [w.nodeIds.at(-1), w])
  )
  const served = new Map(
    ctx.plan.hubPaths.flatMap((p) => (p.serve ?? []).map((s) => [s.nodeId, p.name] as const))
  )
  const outputs: OutputHealth[] = []
  for (const node of ctx.doc.nodes) {
    const block = getBlock(node.type)
    if (!block || block.category !== 'output' || block.passive) continue
    const id = node.id
    const health = ctx.nodes[id]
    const writer = writers.get(id)
    const listener = served.get(id)
    if (!writer && !listener && !health?.off) continue
    const result: OutputHealth = {
      nodeId: id,
      label: node.label ?? id,
      kind:
        node.type === 'output.record' || node.type === 'output.hls'
          ? 'record'
          : node.type === 'output.srtListen'
            ? 'listener'
            : 'send',
      state: 'unknown',
      backupSource: false,
      backupServer: !!writer && ctx.backupServers.has(writer.id)
    }
    outputs.push(result)
    if (!health) continue
    if (health.off) {
      result.state = health.off === 'self' ? 'held' : 'disabled'
      continue
    }
    let impaired = health.state === 'degraded'
    let sourceFault = false
    const selected = (worker: WorkerPlan) => {
      const selection = worker.switch && ctx.nodes[worker.switch]?.selection
      if (selection && !(selection.active === 'backup' ? selection.backupReady : selection.mainReady))
        sourceFault = true
      if (worker.switch && worker.backupReads && ctx.backupSwitch(worker.switch)) {
        result.backupSource = true
        return worker.backupReads
      }
      return worker.reads
    }
    let path = writer ? selected(writer) : listener
    let fallback = false
    let unknown = false
    let stalled = (health.stats?.progressAgeMs ?? 0) > 3000
    const visited = new Set<string>()
    while (path && !visited.has(path)) {
      visited.add(path)
      const upstream = publishers.get(path)
      const source = ctx.flows.get(path)
      const spec = byPath.get(path)
      if (!source || !spec) unknown = true
      else if (!source.online) {
        if (spec.alwaysAvailable) fallback = true
        else unknown = true
      } else if (!source.bytes || source.quietMs >= ctx.sourceQuietMs) stalled = true
      if (!upstream) break
      const nodeId = upstream.nodeIds.at(-1)!
      if (ctx.nodes[nodeId]?.state === 'degraded') impaired = true
      path = selected(upstream)
    }
    if (health.state === 'backoff' || health.state === 'failed') result.state = 'retrying'
    else if (health.state === 'starting') result.state = 'starting'
    else if (health.state !== 'running' && health.state !== 'degraded') result.state = 'waiting'
    else if (!ctx.fresh) result.state = 'unknown'
    else if ((health.stats?.progressAgeMs ?? 0) > 3000) result.state = 'stalled'
    else if (fallback) result.state = 'fallback'
    else if (stalled) result.state = 'stalled'
    else if (unknown) result.state = 'unknown'
    else if (sourceFault) result.state = 'sourceFault'
    else if (impaired) result.state = 'impaired'
    else if (result.backupSource || result.backupServer) result.state = 'backup'
    else result.state = 'running'
  }
  return outputs
}
