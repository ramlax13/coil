import type { PlanDiff, RunPlan, WorkerPlan, WorkerRef } from '@coil/schema'

/**
 * A plan plus the identity of each thing in it. Identity covers what the
 * compiler cannot see: a worker whose stream key *value* was rotated has the
 * same spec but a different identity, and must be restarted.
 */
export interface IdentifiedPlan {
  plan: RunPlan
  workerHashes: Readonly<Record<string, string>>
  pathHashes: Readonly<Record<string, string>>
  /** Identity of the hub's external listeners (addresses and ports). */
  listenerKey: string
  /** Compare actual ingest and receiver keys without exposing them through the plan. */
  accessHashes?: ReadonlyMap<string, string>
}

const ref = (w: WorkerPlan): WorkerRef => ({ id: w.id, kind: w.kind, label: w.label, nodeIds: w.nodeIds })

/**
 * What it takes to get from what is running (`current`) to `desired`.
 * Anything whose identity is unchanged is left completely alone: that is the
 * whole point of the design. Pure, so it can back a dry run ("this will
 * restart: Twitch output") as well as the real apply.
 */
export function diffPlans(current: IdentifiedPlan | null, desired: IdentifiedPlan): PlanDiff {
  const diff: PlanDiff = {
    start: [],
    stop: [],
    restart: [],
    unchanged: [],
    hub: { addPaths: [], removePaths: [], changePaths: [], listenersChange: false },
    interruptedNodeIds: []
  }

  const currentWorkers = new Map((current?.plan.workers ?? []).map((w) => [w.id, w]))
  for (const w of desired.plan.workers) {
    if (!currentWorkers.has(w.id)) diff.start.push(ref(w))
    else if (current!.workerHashes[w.id] !== desired.workerHashes[w.id]) diff.restart.push(ref(w))
    else diff.unchanged.push(ref(w))
  }
  const desiredIds = new Set(desired.plan.workers.map((w) => w.id))
  for (const w of currentWorkers.values()) {
    if (!desiredIds.has(w.id)) diff.stop.push(ref(w))
  }

  const currentPaths = new Set((current?.plan.hubPaths ?? []).map((p) => p.name))
  for (const p of desired.plan.hubPaths) {
    if (!currentPaths.has(p.name)) diff.hub.addPaths.push(p.name)
    else if (current!.pathHashes[p.name] !== desired.pathHashes[p.name]) diff.hub.changePaths.push(p.name)
  }
  const desiredPaths = new Set(desired.plan.hubPaths.map((p) => p.name))
  for (const name of currentPaths) {
    if (!desiredPaths.has(name)) diff.hub.removePaths.push(name)
  }
  diff.hub.listenersChange = current !== null && current.listenerKey !== desired.listenerKey

  // A switch is a rule, not a process: nothing restarts when it changes, but it is still a change.
  const rules = (p: IdentifiedPlan | null) =>
    new Map((p?.plan.switches ?? []).map((s) => [s.nodeId, JSON.stringify(s)]))
  const before = rules(current)
  const after = rules(desired)
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (id) => before.get(id) !== after.get(id)
  )
  if (changed.length > 0) diff.switches = changed.sort()

  // Likewise a path's pre-roll: it decides when readers may start, and is no part of the hub's setup.
  const preRoll = (p: IdentifiedPlan | null) =>
    new Map((p?.plan.hubPaths ?? []).map((h) => [h.name, h.preRoll === true]))
  const was = preRoll(current)
  const settings = desired.plan.hubPaths
    .filter((h) => was.has(h.name) && was.get(h.name) !== (h.preRoll === true))
    .map((h) => h.nodeId)
  // And the receivers a path lets in: they are served by the hub, not by a process.
  const served = (p: IdentifiedPlan | null) =>
    new Map(
      (p?.plan.hubPaths ?? []).flatMap((h) =>
        (h.serve ?? []).map((s) => [s.nodeId, JSON.stringify([h.name, s])])
      )
    )
  if (current) {
    for (const [id, hash] of desired.accessHashes ?? []) {
      if (current.accessHashes?.has(id) && current.accessHashes.get(id) !== hash) settings.push(id)
    }
    const servedBefore = served(current)
    const servedAfter = served(desired)
    for (const id of new Set([...servedBefore.keys(), ...servedAfter.keys()])) {
      if (servedBefore.get(id) !== servedAfter.get(id)) settings.push(id)
    }
  }
  if (settings.length > 0) diff.settings = [...new Set(settings)].sort()

  diff.interruptedNodeIds = interrupted(current, desired, diff)
  return diff
}

/**
 * Blocks whose stream a viewer would see interrupted. A restarted worker
 * interrupts its own block and everything downstream of the path it writes;
 * a reconfigured hub path drops its readers; a listener change reconnects
 * everything. Blocks that only exist after the change are not "interrupted".
 */
function interrupted(current: IdentifiedPlan | null, desired: IdentifiedPlan, diff: PlanDiff): string[] {
  if (!current) return []
  const existing = new Set(current.plan.workers.flatMap((w) => w.nodeIds))
  for (const p of current.plan.hubPaths) existing.add(p.nodeId)
  if (diff.hub.listenersChange) return [...existing].sort()

  const hit = new Set<string>()
  const disturbedPaths = new Set<string>(diff.hub.changePaths)
  const restarted = new Set([...diff.restart, ...diff.stop].map((w) => w.id))
  for (const w of current.plan.workers) {
    if (!restarted.has(w.id)) continue
    for (const id of w.nodeIds) hit.add(id)
    if (w.writes) disturbedPaths.add(w.writes)
  }
  // Follow the stream downstream through the plan that will be running.
  let grew = true
  while (grew) {
    grew = false
    for (const w of desired.plan.workers) {
      if (!(w.reads && disturbedPaths.has(w.reads)) && !(w.backupReads && disturbedPaths.has(w.backupReads)))
        continue
      for (const id of w.nodeIds) {
        if (!hit.has(id)) {
          hit.add(id)
          grew = true
        }
      }
      if (w.writes && !disturbedPaths.has(w.writes)) {
        disturbedPaths.add(w.writes)
        grew = true
      }
    }
  }
  return [...hit].filter((id) => existing.has(id)).sort()
}
