import { createHash } from 'node:crypto'
import { getBlock, watchCommand } from '@coil/blocks'
import type { BlockDef, BlockPlan, FilterStep, Frame, PlanContext } from '@coil/blocks'
import type {
  Diagnostic,
  HubPathPlan,
  PipelineDoc,
  PipelineNode,
  RunPlan,
  SwitchPlan,
  VideoCodec,
  WorkerKind,
  WorkerPlan
} from '@coil/schema'

/** Filter blocks have no process of their own: they run inside the encoder they lead to. */
const KIND_BY_CATEGORY = { input: 'source', process: 'encode', output: 'egress' } as const
const KIND_ORDER: Record<WorkerKind, number> = { source: 0, encode: 1, egress: 2 }

interface Resolved {
  node: PipelineNode
  block: BlockDef
  /** Parsed config, or undefined if it failed validation. */
  config: unknown
  configIssues: Diagnostic[]
  parent?: Resolved
  /** For a switch block: its second source. `parent` is its main one. */
  backup?: Resolved
  children: Resolved[]
}

/** What to call a block in a message: the user's own name for it, or else the name of its type. */
const title = (r: { node: PipelineNode; block: BlockDef }): string => r.node.label ?? r.block.ui.label

/** A config problem in the words the form uses: the field's title, and "is required" for a missing value. */
function configMessage(block: BlockDef, name0: string, field: string, message: string): string {
  if (!field) return `${name0}: ${message}`
  const shape = (block.config as { shape?: Record<string, { meta?: () => { title?: unknown } | undefined }> })
    .shape
  const title = shape?.[field]?.meta?.()?.title
  const name = typeof title === 'string' ? title : field
  return /received undefined/.test(message)
    ? `${name0}: ${name} is required`
    : `${name0}: ${name}: ${message}`
}

/** Stable short hash of a value with sorted keys. */
export function hashOf(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  )
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

/**
 * Turn a pipeline document into a RunPlan: the hub paths that must exist and
 * the worker processes that must be running.
 *
 * Pure and deterministic: the same doc always gives the same plan, on every
 * platform. Invalid input produces diagnostics, never an exception. If any
 * diagnostic is an error the plan is empty: a doc is either runnable or not.
 *
 * `held` names blocks that are not going to be started. An output among them whose settings are
 * incomplete is left out of the plan with a warning, where it would otherwise be an error: a
 * destination that is not filled in yet must not keep the rest from being looked at.
 */
export function compile(
  doc: PipelineDoc,
  opts: { held?: ReadonlySet<string>; enhancedRtmp?: boolean; files?: PlanContext['files'] } = {}
): RunPlan {
  const diagnostics: Diagnostic[] = []
  const error = (code: string, message: string, nodeId?: string, field?: string) =>
    diagnostics.push({
      severity: 'error',
      code,
      message,
      ...(nodeId ? { nodeId } : {}),
      ...(field ? { field } : {})
    })
  const warn = (code: string, message: string, nodeId?: string) =>
    diagnostics.push({ severity: 'warning', code, message, ...(nodeId ? { nodeId } : {}) })

  // 1. Resolve each node to its block definition and validate its config.
  const byId = new Map<string, Resolved>()
  for (const node of doc.nodes) {
    if (byId.has(node.id)) {
      error('graph.duplicateId', `Two blocks share the id "${node.id}"`, node.id)
      continue
    }
    const block = getBlock(node.type)
    if (!block) {
      error('block.unknown', `Unknown block type "${node.type}"`, node.id)
      continue
    }
    const parsed = block.config.safeParse(node.config)
    const configIssues: Diagnostic[] = parsed.success
      ? []
      : parsed.error.issues.map((issue) => {
          const field = issue.path.map(String).join('.')
          return {
            severity: 'error',
            code: 'config.invalid',
            message: configMessage(block, node.label ?? block.ui.label, field, issue.message),
            nodeId: node.id,
            ...(field ? { field } : {})
          }
        })
    byId.set(node.id, {
      node,
      block,
      config: parsed.success ? parsed.data : undefined,
      configIssues,
      children: []
    })
  }

  // 2. Wire up edges. Every processing block and output takes exactly one input.
  const seenEdges = new Set<string>()
  for (const edge of doc.edges) {
    const source = byId.get(edge.source)
    const target = byId.get(edge.target)
    if (!source || !target) {
      // An edge to a block that was removed or failed to resolve; the block's own diagnostic covers it.
      if (!doc.nodes.some((n) => n.id === edge.source) || !doc.nodes.some((n) => n.id === edge.target)) {
        warn('graph.danglingEdge', `A connection points at a block that does not exist; it is ignored`)
      }
      continue
    }
    const key = `${edge.source}>${edge.target}`
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    if (source === target) {
      error('graph.cycle', `${title(source)} is connected to itself`, source.node.id)
      continue
    }
    if (source.block.category === 'output') {
      error(
        'graph.badConnection',
        `${title(source)} is an output and cannot feed another block`,
        source.node.id
      )
      continue
    }
    if (target.block.category === 'input') {
      error(
        'graph.badConnection',
        `${title(target)} is an input and cannot receive a connection`,
        target.node.id
      )
      continue
    }
    if (target.block.category === 'switch') {
      // A switch chooses between whole streams, so each of its two inputs is something that
      // publishes one: an input or an encoder.
      if (source.block.category !== 'input' && source.block.category !== 'process') {
        error(
          'graph.badConnection',
          `${title(target)} chooses between sources, so it takes inputs and encoders. ${title(source)} is neither.`,
          target.node.id
        )
        continue
      }
      // The handle says which input this is. Without one (a hand-written file), the first is main.
      const slot =
        edge.targetHandle === 'backup' || (edge.targetHandle !== 'main' && target.parent)
          ? 'backup'
          : 'parent'
      if (target[slot]) {
        error(
          'graph.multipleInputs',
          `${title(target)} already has a ${slot === 'backup' ? 'backup' : 'main'} source; it takes one of each`,
          target.node.id
        )
        continue
      }
      target[slot] = source
      source.children.push(target)
      continue
    }
    if (source.block.category === 'filter' && target.block.category === 'output') {
      // Filters work on decoded pictures and sound; only an encoder can turn those back into a stream.
      error(
        'graph.filterNeedsEncoder',
        `${title(target)} is connected straight to ${title(source)}, which changes the picture or sound. Put an Encoder between them.`,
        target.node.id
      )
      continue
    }
    if (target.parent) {
      error(
        'graph.multipleInputs',
        `${title(target)} has more than one incoming connection; it can take only one`,
        target.node.id
      )
      continue
    }
    target.parent = source
    source.children.push(target)
  }

  // 2b. A switch's backup must not be fed, however indirectly, by the switch itself: an encoder
  //     cannot be its own stand-in. The main chain is checked for loops in step 3; this is the
  //     same check for the second way into a switch.
  for (const sw of byId.values()) {
    if (!sw.backup) continue
    const seen = new Set<Resolved>()
    const above = [sw.backup]
    let loops = false
    for (let r = above.pop(); r; r = above.pop()) {
      if (r === sw) {
        loops = true
        break
      }
      if (seen.has(r)) continue
      seen.add(r)
      if (r.parent) above.push(r.parent)
      if (r.backup) above.push(r.backup)
    }
    if (!loops) continue
    error('graph.cycle', `${title(sw)}: its backup source is fed by the switch itself`, sw.node.id)
    sw.backup.children = sw.backup.children.filter((c) => c !== sw)
    delete sw.backup
  }

  // 3. Find each block's root. With one parent per block, a chain that never reaches an input is either
  //    unconnected or a loop.
  const rootOf = (start: Resolved): Resolved | 'cycle' | 'none' => {
    const seen = new Set<Resolved>()
    let cur = start
    while (cur.parent) {
      if (seen.has(cur)) return 'cycle'
      seen.add(cur)
      cur = cur.parent
    }
    return cur.block.category === 'input' ? cur : 'none'
  }
  const reported = new Set<string>()
  const live = new Set<Resolved>()
  for (const r of byId.values()) {
    const root = rootOf(r)
    if (root === 'cycle') {
      if (!reported.has(r.node.id)) error('graph.cycle', `${title(r)} is part of a loop`, r.node.id)
      reported.add(r.node.id)
    } else if (root !== 'none') {
      live.add(r)
    }
  }

  // 4. A block is active if it is fed by an input and leads to at least one output. Only active blocks run.
  const leadsToOutput = (r: Resolved): boolean =>
    r.block.category === 'output' || r.children.some((c) => live.has(c) && leadsToOutput(c))
  const active = [...live].filter(leadsToOutput)
  const activeSet = new Set(active)
  for (const r of byId.values()) {
    if (activeSet.has(r) || reported.has(r.node.id)) continue
    const why = live.has(r) ? 'does not lead to an output' : 'is not connected to an input'
    warn('graph.unused', `${title(r)} ${why}, so it will not run`, r.node.id)
  }

  // 5. Config problems block the run only where they matter. A half-configured block that is not wired
  //    in yet should not stop the rest of the pipeline from starting.
  //    Nor should an output that is held back: it is not about to send anything.
  const unplanned = new Set<Resolved>()
  for (const r of byId.values()) {
    const held = r.block.category === 'output' && opts.held?.has(r.node.id) === true
    if (held && r.config === undefined) unplanned.add(r)
    for (const issue of r.configIssues) {
      diagnostics.push(activeSet.has(r) && !held ? issue : { ...issue, severity: 'warning' })
    }
  }

  if (active.length === 0 && !diagnostics.some((d) => d.severity === 'error')) {
    error('graph.empty', 'Nothing to run: connect an input to an output')
  }
  if (diagnostics.some((d) => d.severity === 'error')) {
    return { hubPaths: [], workers: [], diagnostics }
  }

  // 6. Ask each active block for its part of the plan. Inputs and encoders publish a hub stream;
  //    every filter block between a hub stream and an encoder runs inside that encoder's process,
  //    so a chain of them costs one decode and one encode however long it is.
  const isFilter = (r: Resolved): boolean => r.block.category === 'filter'
  const isSwitch = (r: Resolved): boolean => r.block.category === 'switch'
  const pathOf = (r: Resolved): string =>
    r.block.category === 'input'
      ? `src/${r.node.id}`
      : r.block.category === 'process'
        ? `stage/${r.node.id}`
        : ''
  /** The nearest block upstream that is not a filter: a block that publishes a hub stream, or a switch. */
  const streamParent = (r: Resolved): Resolved | undefined => {
    let p = r.parent
    while (p && isFilter(p)) p = p.parent
    return p
  }
  /** The filter blocks between a block and its hub stream, in the order the stream passes through them. */
  const filtersBefore = (r: Resolved): Resolved[] => {
    const chain: Resolved[] = []
    for (let p = r.parent; p && isFilter(p); p = p.parent) chain.unshift(p)
    return chain
  }
  /**
   * Active blocks that read a block's hub stream: outputs, and encoders through any filters.
   * With `throughSwitches`, also those that may be pointed at it by a switch.
   */
  const readersOf = (r: Resolved, throughSwitches = true): Resolved[] =>
    r.children.flatMap((c) =>
      !activeSet.has(c)
        ? []
        : isFilter(c)
          ? readersOf(c, throughSwitches)
          : isSwitch(c)
            ? throughSwitches
              ? readersOf(c, true)
              : []
            : [c]
    )
  // A switch sits below both of its sources, so that both are planned before whatever reads it.
  const depthOf = (r: Resolved): number =>
    Math.max(r.parent ? depthOf(r.parent) + 1 : 0, r.backup ? depthOf(r.backup) + 1 : 0)

  const hub: PlanContext['hub'] = (path, proto, mode) => ({ hub: { path, proto, mode } })
  // A filter that feeds two encoders is planned once for each, so its diagnostics can repeat.
  const seenDiagnostics = new Set<string>()
  const report = (d: Diagnostic) => {
    const key = JSON.stringify(d)
    if (!seenDiagnostics.has(key)) diagnostics.push(d)
    seenDiagnostics.add(key)
  }
  const planBlock = (r: Resolved, ctx: Omit<PlanContext, 'nodeId' | 'settings' | 'hub'>) => {
    try {
      const part = r.block.plan(r.config, {
        nodeId: r.node.id,
        settings: doc.settings,
        hub,
        enhancedRtmp: opts.enhancedRtmp ?? true,
        files: opts.files,
        ...ctx
      })
      for (const d of part.diagnostics ?? []) report({ ...d, nodeId: r.node.id })
      return part
    } catch (err) {
      // A block definition bug must not take the compiler down with it.
      report({
        severity: 'error',
        code: 'block.planFailed',
        message: `${title(r)}: ${err instanceof Error ? err.message : String(err)}`,
        nodeId: r.node.id
      })
      return undefined
    }
  }
  const noFilters = (): FilterStep[] => []

  const hubPaths: HubPathPlan[] = []
  const workers: WorkerPlan[] = []
  const codecOf = new Map<Resolved, VideoCodec>()
  const audioTracksOf = new Map<Resolved, number>()
  // Parents first, so a block can be told what the encoder above it emits.
  const streamBlocks = active
    .filter((r) => !isFilter(r) && !isSwitch(r) && !unplanned.has(r))
    .sort((a, b) => depthOf(a) - depthOf(b))
  /** Switches that have both sources and so have a choice to make. */
  const choosing = new Map<Resolved, { main: Resolved; backup: Resolved }>()
  for (const r of streamBlocks) {
    const self = pathOf(r)
    const above = streamParent(r)
    // Reading through a switch: the command is compiled for the main source, and the engine may
    // point it at the backup. What the reader is told about its stream has to hold for both.
    const via = above && isSwitch(above) ? above : undefined
    const parent = via ? via.parent : above
    const backup = via?.backup && activeSet.has(via.backup) ? via.backup : undefined
    if (via && parent && backup) choosing.set(via, { main: parent, backup })
    const upstream = parent ? pathOf(parent) : ''
    const chain = r.block.category === 'process' ? filtersBefore(r) : []
    const upstreamVideoCodec =
      (parent && codecOf.get(parent)) === 'hevc' || (backup && codecOf.get(backup)) === 'hevc'
        ? 'hevc'
        : backup && !codecOf.has(backup)
          ? undefined
          : parent && codecOf.get(parent)
    const part: BlockPlan | undefined = planBlock(r, {
      self,
      upstream,
      // Use the same local reader on both positions of a contribution switch.
      // Only the hub path changes on a take, including a live RTMP standby.
      contributionClock: [parent, backup].some(
        (source) => source && ['input.udp', 'input.srtListen', 'input.srtCaller'].includes(source.node.type)
      ),
      ...(upstreamVideoCodec ? { upstreamVideoCodec } : {}),
      upstreamAudioTracks: (parent && audioTracksOf.get(parent)) ?? 1,
      filters: (frame: Frame) =>
        chain.flatMap((f) => {
          const step = planBlock(f, {
            self: '',
            upstream: '',
            upstreamAudioTracks: 1,
            frame,
            filters: noFilters
          })?.filter
          return step ? [step] : []
        })
    })
    if (!part) continue
    if (part.path?.slate) codecOf.set(r, part.path.slate.videoCodec)
    const audioTracks = part.path?.audioTracks ?? 1
    audioTracksOf.set(r, audioTracks)

    if (self) {
      const readers = readersOf(r)
      const fedToEncoder = readers.some((c) => c.block.category === 'process')
      const wantsFallback = part.path?.alwaysAvailable ?? false
      const isSource = r.block.category === 'input'
      // The hub's fallback on a source path has a fixed format of its own. An encoder absorbs that; an
      // output copying straight from the source would pass a mid-stream format change on to the
      // platform. So sources only keep readers attached when an encoder is among them.
      const alwaysAvailable = wantsFallback && (!isSource || fedToEncoder)
      if (isSource && wantsFallback) {
        // Outputs behind a switch get a warning of their own, below.
        for (const c of readersOf(r, false)) {
          if (c.block.category !== 'output' || c.block.passive) continue
          warn(
            'restream.noFallback',
            `${title(c)} is connected straight to ${title(r)}, so it will disconnect whenever that source drops. Put an Encoder between them to keep it alive.`,
            c.node.id
          )
        }
      }
      hubPaths.push({
        name: self,
        nodeId: r.node.id,
        kind: isSource ? 'src' : 'stage',
        alwaysAvailable,
        ...(part.path?.slate ? { slate: part.path.slate } : {}),
        ...(audioTracks > 1 ? { audioTracks } : {}),
        ...(part.path?.preRoll && alwaysAvailable ? { preRoll: true } : {}),
        ...(part.path?.ingest ? { ingest: part.path.ingest } : {})
      })
    }

    if (part.serve) {
      // Served by the hub from the stream this output is connected to. Behind a switch there is no
      // such single stream: the switch points processes at one source or the other, and this has none.
      const served = hubPaths.find((p) => p.name === upstream)
      if (via && backup) {
        error(
          'serve.afterSwitch',
          `${title(r)} is connected straight to ${title(via)}. Put an Encoder between them: receivers are sent one stream, and the switch has two.`,
          r.node.id
        )
      } else if (served) {
        served.serve = [...(served.serve ?? []), { nodeId: r.node.id, ...part.serve }]
      }
    }

    if (part.worker) {
      const kind: WorkerKind = KIND_BY_CATEGORY[r.block.category as keyof typeof KIND_BY_CATEGORY]
      const spec = {
        kind,
        argv: part.worker.argv,
        ...(part.worker.backupArgv ? { backupArgv: part.worker.backupArgv } : {}),
        restart: part.worker.restart,
        ...(upstream ? { reads: upstream } : {}),
        ...(via && backup ? { backupReads: pathOf(backup), switch: via.node.id } : {}),
        ...(self ? { writes: self } : {})
      }
      if (via && backup && r.block.category === 'output' && !r.block.passive) {
        warn(
          'switch.noEncoder',
          `${title(r)} is connected straight to ${title(via)}, so it will reconnect to its destination every time the source changes. Put an Encoder after the switch to keep it connected.`,
          r.node.id
        )
      }
      workers.push({
        id: `${kind}:${r.node.id}`,
        specHash: hashOf(spec),
        // The encoder's process is also where its filters run: their health is its health.
        nodeIds: [...chain.map((f) => f.node.id), r.node.id],
        // The user's name for the block, if it has one. Not part of the worker's identity (`spec`
        // above), so renaming a block restarts nothing.
        label: r.node.label ?? part.worker.label,
        ...spec,
        ...(part.worker.needs?.length ? { needs: part.worker.needs } : {}),
        ...(part.worker.watch ? { watch: true } : {}),
        ...(part.worker.alarmTiming ? { alarmTiming: part.worker.alarmTiming } : {})
      })
    }
  }

  // 6b. Switches. Each contributes its rule; the streams it chooses between were found above.
  const switches: SwitchPlan[] = []
  for (const sw of active.filter(isSwitch)) {
    const rule = planBlock(sw, { self: '', upstream: '', upstreamAudioTracks: 1, filters: noFilters })?.switch
    const choice = choosing.get(sw)
    if (!rule) continue
    if (!choice) {
      // Only a main source: it passes straight through, and there is nothing to switch to.
      warn(
        'switch.noBackup',
        `${title(sw)} has no backup source connected, so it can only pass its main source on`,
        sw.node.id
      )
      continue
    }
    const tracks = [audioTracksOf.get(choice.main) ?? 1, audioTracksOf.get(choice.backup) ?? 1] as const
    if (tracks[0] !== tracks[1]) {
      // Everything after the switch is planned for one number of tracks; it has to hold for both.
      error(
        'switch.trackMismatch',
        `${title(sw)}: the main source carries ${tracks[0]} audio track${tracks[0] === 1 ? '' : 's'} and the backup ${tracks[1]}. Both must carry the same number.`,
        sw.node.id
      )
      continue
    }
    const { watch, watchBackup, ...timing } = rule
    const main = pathOf(choice.main)
    const backup = pathOf(choice.backup)
    // Keep checking the same physical feed after a take. These workers never follow the switch.
    const addWatcher = (source: Resolved, settings: NonNullable<typeof watch>, standby: boolean) => {
      const reads = pathOf(source)
      const command = watchCommand(hub(reads, 'rtsp', 'read'), settings, standby)
      const spec = { kind: 'egress' as const, argv: command.argv, restart: 'always' as const, reads }
      const id = standby ? `watch:backup:${sw.node.id}` : `watch:${sw.node.id}`
      const { blackAfterSec, frozenAfterSec } = settings
      workers.push({
        id,
        specHash: hashOf(spec),
        nodeIds: [sw.node.id],
        label: `Watching ${title(source)} for ${title(sw)}`,
        ...spec,
        needs: command.needs,
        watch: true,
        alarmTiming: { blackAfterSec, frozenAfterSec }
      })
      return id
    }
    switches.push({
      nodeId: sw.node.id,
      main,
      backup,
      ...timing,
      ...(watch ? { watcher: addWatcher(choice.main, watch, false) } : {}),
      ...(watchBackup
        ? {
            standby: {
              watcher: addWatcher(choice.backup, watchBackup, true),
              checkSec: watchBackup.blackAfterSec
            }
          }
        : {})
    })
  }

  // 7. The hub has one RTMP listener and one SRT listener, so every ingest of a protocol shares them.
  //    Outputs that receivers call in to use the same SRT listener, so they count too.
  for (const protocol of ['rtmp', 'srt'] as const) {
    const listeners = hubPaths.flatMap((p) => [
      ...(p.ingest?.protocol === protocol ? [{ nodeId: p.nodeId, ...p.ingest }] : []),
      ...(p.serve ?? []).filter((s) => s.protocol === protocol)
    ])
    for (const l of listeners) {
      if (l.nodeId === 'any' || l.nodeId === 'engine') {
        error(
          'ingest.reservedUser',
          'Use a different block ID. The media hub reserves "any" and "engine".',
          l.nodeId
        )
      }
    }
    const first = listeners[0]
    for (const l of listeners.slice(1)) {
      if (l.port !== first!.port || l.exposure !== first!.exposure) {
        error(
          'ingest.conflict',
          `All ${protocol.toUpperCase()} ingest blocks${protocol === 'srt' ? ' and SRT outputs for receivers' : ''} must use the same port and the same "accept connections from" setting`,
          l.nodeId
        )
      }
    }
  }

  if (diagnostics.some((d) => d.severity === 'error')) {
    return { hubPaths: [], workers: [], diagnostics }
  }
  hubPaths.sort((a, b) => (a.name < b.name ? -1 : 1))
  workers.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.id < b.id ? -1 : 1))
  switches.sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1))
  return { hubPaths, workers, ...(switches.length > 0 ? { switches } : {}), diagnostics }
}
