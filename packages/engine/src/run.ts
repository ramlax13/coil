import { getBlock } from '@coil/blocks'
import type { Diagnostic, PipelineDoc, RunPlan } from '@coil/schema'

/**
 * Which blocks of a running pipeline are switched off.
 *
 * This is not part of the document and not part of the plan: it is what the operator has asked for
 * since Start, like which source a Backup switch is on. It lasts until the pipeline stops.
 */
export interface RunState {
  /**
   * `hold`: outputs stay off until each is started. This is how a pipeline is looked at before
   * anything is sent anywhere, and it covers outputs added later too.
   */
  outputs: 'run' | 'hold'
  /** What the operator asked of one block: true to run it, false to stop it. Wins over the default. */
  overrides: ReadonlyMap<string, boolean>
}

export const RUN_EVERYTHING: RunState = { outputs: 'run', overrides: new Map() }

/** Why a block is off: it was stopped, or everything that feeds it was. */
export type OffReason = 'self' | 'upstream'

const categoryOf = (doc: PipelineDoc, nodeId: string) =>
  getBlock(doc.nodes.find((n) => n.id === nodeId)?.type ?? '')

/**
 * Can this block be started and stopped on its own? Encoders and outputs can. An input cannot: what
 * should go out while a source is away is the fallback's job, not a stop button's. Picture and sound
 * blocks and switches have no process of their own to stop.
 */
export function canSwitch(doc: PipelineDoc, nodeId: string): boolean {
  const category = categoryOf(doc, nodeId)?.category
  return category === 'process' || category === 'output'
}

/** An output that sends or writes something, as opposed to one that only watches (a Stream alarm). */
function sends(doc: PipelineDoc, nodeId: string): boolean {
  const block = categoryOf(doc, nodeId)
  return block?.category === 'output' && !block.passive
}

/**
 * The blocks that are off, and why. A block is off if it was stopped, or if it is fed only by blocks
 * that are off: an output has nothing to send while its encoder is stopped, and sending the "be right
 * back" slate for a stream that was stopped on purpose would be wrong. A Backup switch is off only
 * when both of its sources are.
 */
export function offNodes(doc: PipelineDoc, state: RunState): Map<string, OffReason> {
  const parents = new Map<string, string[]>()
  for (const e of doc.edges) parents.set(e.target, [...(parents.get(e.target) ?? []), e.source])

  const off = new Map<string, OffReason>()
  const seen = new Map<string, boolean>()
  const isOff = (id: string): boolean => {
    const known = seen.get(id)
    if (known !== undefined) return known
    seen.set(id, false) // A loop is the compiler's to report; here it must only not hang.
    let reason: OffReason | undefined
    if (canSwitch(doc, id)) {
      const asked = state.overrides.get(id)
      const running = asked ?? !(state.outputs === 'hold' && sends(doc, id))
      if (!running) reason = 'self'
    }
    if (!reason) {
      const from = parents.get(id) ?? []
      if (from.length > 0 && from.every(isOff)) reason = 'upstream'
    }
    seen.set(id, reason !== undefined)
    if (reason) off.set(id, reason)
    return reason !== undefined
  }
  for (const n of doc.nodes) isOff(n.id)
  return off
}

/**
 * The plan with the processes of blocks that are off taken out, and with receivers no longer let in
 * to a listener output that is off. Hub paths stay: a stopped encoder's stream is still there to be
 * looked at (showing its fallback), and starting it again must not reconfigure the hub.
 */
export function withoutOff(plan: RunPlan, off: ReadonlyMap<string, OffReason>): RunPlan {
  if (off.size === 0) return plan
  return {
    ...plan,
    // The last block of a worker is the one it belongs to: the encoder, not the filters it runs.
    workers: plan.workers.filter((w) => !off.has(w.nodeIds.at(-1) ?? '')),
    hubPaths: plan.hubPaths.map((p) => {
      if (!p.serve?.some((s) => off.has(s.nodeId))) return p
      const { serve, ...rest } = p
      const kept = serve.filter((s) => !off.has(s.nodeId))
      return kept.length > 0 ? { ...rest, serve: kept } : rest
    })
  }
}

/**
 * A missing stream key or folder must not keep a pipeline from starting when the output that needs
 * it is off: that is the point of looking before sending. The problem is still shown, as a warning
 * that says what it will stop.
 */
export function softenOff(diagnostics: Diagnostic[], off: ReadonlyMap<string, OffReason>): Diagnostic[] {
  return diagnostics.map((d) =>
    d.severity === 'error' && d.nodeId !== undefined && off.has(d.nodeId)
      ? { ...d, severity: 'warning' as const, message: `${d.message} (This block cannot start until then.)` }
      : d
  )
}

/** The run state after the operator starts and stops some blocks. Requests for other blocks are dropped. */
export function switchBlocks(
  doc: PipelineDoc,
  state: RunState,
  change: { on?: readonly string[]; off?: readonly string[]; allOutputs?: boolean }
): RunState {
  const overrides = new Map(state.overrides)
  let outputs = state.outputs
  if (change.allOutputs) {
    outputs = 'run'
    for (const [id, running] of overrides) if (!running && sends(doc, id)) overrides.delete(id)
  }
  for (const id of change.on ?? []) if (canSwitch(doc, id)) overrides.set(id, true)
  for (const id of change.off ?? []) if (canSwitch(doc, id)) overrides.set(id, false)
  // Blocks that have left the document take their requests with them.
  const present = new Set(doc.nodes.map((n) => n.id))
  for (const id of [...overrides.keys()]) if (!present.has(id)) overrides.delete(id)
  return { outputs, overrides }
}
