import type { ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getBlock } from '@coil/blocks'
import { hasErrors, parseDoc } from '@coil/schema'
import type {
  Diagnostic,
  EngineEvent,
  EngineSnapshot,
  EngineStatus,
  Incident,
  HubPathPlan,
  LogLine,
  NodeHealth,
  PipelineDoc,
  PlanDiff,
  CaptureDevices,
  FfmpegInstall,
  FfmpegStatus,
  PreviewSink,
  ProbeReply,
  RunPlan,
  SwitchPlan,
  WorkerPlan,
  WorkerSnapshot
} from '@coil/schema'
import { defaultStateDir, resolveBinaries } from './binaries'
import {
  canInstallFfmpeg,
  FFMPEG_BUILD,
  InstallError,
  installedFfmpeg,
  installFfmpeg
} from './ffmpeg-install'
import type { BinaryPaths } from './binaries'
import { listCaptureDevices } from './devices'
import { deliveryOf } from './delivery'
import { checkFiles, filesUnchanged } from './file-media'
import type { CheckedFiles } from './file-media'
import { compile, hashOf } from './compiler/compile'
import {
  checkStandby,
  describeSwitch,
  initialSwitch,
  stepSwitch,
  SWITCH_MESSAGES,
  useBackupDestination
} from './failover'
import type { StandbyCheck, SwitchState } from './failover'
import { buildHubSetup, listenerKeyOf, ingestAddress, listenerAddress } from './hub/config'
import type { HubRuntime, HubSetup } from './hub/config'
import { observeFlow, signalOf } from './hub/flow'
import type { PathFlow } from './hub/flow'
import { HubManager } from './hub/manager'
import { freeTcpPort, freeUdpPort } from './hub/ports'
import { ensureSlate, slateFileName } from './hub/slate'
import { activeAlarms, alarmName, BlackHold, describeAlarms, parseAlarmLine } from './monitor/alarms'
import type { AlarmChange, AlarmKind, AlarmReset } from './monitor/alarms'
import { MonitorManager } from './monitor/monitor'
import type { MonitorTimings, PreviewTarget } from './monitor/monitor'
import {
  displayArgv,
  hubUrl,
  REDACTED,
  Redactor,
  resolveArgv,
  secretsUsedBy,
  secretsUsedByPlan
} from './plan/resolve'
import { MIN_FFMPEG_MAJOR, preflight, udpBinding, probeFfmpeg } from './preflight'
import { ffprobeBeside, parseProbe, probeArgs, runProbe } from './probe'
import { diffPlans } from './reconciler/diff'
import type { IdentifiedPlan } from './reconciler/diff'
import { canSwitch, offNodes, RUN_EVERYTHING, softenOff, switchBlocks, withoutOff } from './run'
import type { OffReason, RunState } from './run'
import { ChildRegistry, reapOrphans, systemInspector } from './supervisor/orphans'
import type { ProcessInspector } from './supervisor/orphans'
import { claimStateDir } from './supervisor/ownership'
import { spawnProcess } from './supervisor/process'
import type { SpawnFn } from './supervisor/process'
import { Worker } from './supervisor/worker'
import type { WorkerTimings } from './supervisor/worker'
import { LogBook } from './telemetry/logs'

/** Prepended to every worker's ffmpeg command: quiet logs, machine-readable progress on stdout. */
export const FFMPEG_PREFIX: readonly string[] = [
  '-hide_banner',
  '-nostats',
  '-loglevel',
  'warning',
  '-progress',
  'pipe:1',
  '-stats_period',
  '0.5'
]

export type Secrets = Readonly<Record<string, string>>

export interface EngineOptions {
  /** Working directory for the pidfile, hub config, slates and logs. */
  stateDir?: string
  binaries?: BinaryPaths
  spawn?: SpawnFn
  inspector?: ProcessInspector
  timings?: Partial<WorkerTimings>
  monitorTimings?: Partial<MonitorTimings>
  hubPollIntervalMs?: number
  /** Refuse an apply if the desired hub setup cannot be confirmed within this time. Default 15 s. */
  hubReadyTimeoutMs?: number
  /** Write per-worker log files under the state dir. Default true. */
  logFiles?: boolean
  /** How long a source may take to say what it holds before the probe gives up. Default 15 s. */
  probeTimeoutMs?: number
}

export interface PlanResult {
  plan: RunPlan
  diagnostics: Diagnostic[]
  /** What applying this doc would change. Absent when the doc cannot run. */
  diff?: PlanDiff
}

export interface ApplyResult {
  ok: boolean
  diagnostics: Diagnostic[]
  diff?: PlanDiff
  /** Outputs that "start all outputs" left off because they cannot start yet. */
  skipped?: string[]
}

/** A probe reads a source, never the hub, so its arguments hold no hub address to fill in. */
const NO_HUB = { ports: { rtsp: 0, rtmp: 0, srt: 0 }, user: '', pass: '' }

// Keep a stalled network socket from freezing the outgoing program until the transport times out.
// This only parks readers of source paths with keep-alive, never a direct copy or an output.
const SOURCE_STALL_MS = 1500
const PLAN_CHANGED = 'The running pipeline changed. Check its current state and try again.'

const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

/**
 * The headless runtime. Give it a pipeline document and it makes the running
 * processes match: `apply` can be called again at any time with an edited
 * document and only what changed is restarted. It has no UI and no Electron
 * dependency; the desktop app and the CLI are both just clients of it.
 */
export class Engine {
  private readonly stateDir: string
  private readonly binaries: BinaryPaths
  private enhancedRtmp = true
  private files: CheckedFiles = new Map()
  private readonly spawn: SpawnFn
  private readonly redactor = new Redactor()
  private readonly logs: LogBook
  private readonly registry: ChildRegistry
  private readonly listeners = new Set<(event: EngineEvent) => void>()
  private readonly workers = new Map<string, Worker>()
  private readonly monitors: MonitorManager
  private hub: HubManager | null = null
  private runtime: HubRuntime | null = null
  private setup: HubSetup | null = null
  /** What is running: the plan without the blocks that are switched off. */
  private current: IdentifiedPlan | null = null
  /** The whole plan, blocks that are off included: what they would run and read if started. */
  private full: RunPlan | null = null
  /** Which blocks are switched off, by the operator's hand or because what feeds them is. */
  private run: RunState = RUN_EVERYTHING
  private off: ReadonlyMap<string, OffReason> = new Map()
  /** The user's own names for blocks, for messages. Kept apart from the plan: a rename restarts nothing. */
  private names = new Map<string, string>()
  private doc: PipelineDoc | null = null
  private secrets: Secrets = {}
  private status: EngineStatus = 'idle'
  private diagnostics: Diagnostic[] = []
  private revision = 0
  private appliedId = randomBytes(16).toString('hex')
  private emitScheduled = false
  private queue: Promise<unknown> = Promise.resolve()
  private initialized: Promise<number> | null = null
  private releaseStateDir?: () => Promise<void>
  private shutdownTask?: Promise<void>
  private registryUnavailable = false
  private readonly unavailableLogs = new Set<string>()
  private readonly incidents: Incident[] = []
  private lastMediaPoll: number | undefined
  private pathBytes = new Map<string, PathFlow>()
  private readonly upstream = new Map<string, string>()
  private readonly stalledInputs = new Set<string>()
  private readonly lostFeeds = new Set<string>()
  private hubInterrupted = false
  private lastStatsAt = 0
  private readonly probes = new Set<ChildProcess>()
  private installing: { abort: AbortController; done: Promise<void> } | null = null
  /** Where each Backup switch is. Kept across applies, so an unrelated edit does not reset a switch. */
  private readonly switchStates = new Map<string, SwitchState>()
  private readonly standbyChecks = new Map<string, StandbyCheck>()
  /** Faults each Stream alarm worker currently sees. */
  private readonly alarms = new Map<string, Set<AlarmKind>>()
  /** Of those, the ones the user has been told about and not yet told are over. */
  private readonly alarmsTold = new Map<string, Set<AlarmKind>>()
  /** Outputs currently sending to their backup destination. */
  private readonly onBackupDestination = new Set<string>()
  /** Workers a switch has just restarted on purpose: their ending is not news. */
  private readonly switched = new Set<string>()
  private readonly killOnExit = () => this.killAllNow()

  constructor(private readonly opts: EngineOptions = {}) {
    this.stateDir = opts.stateDir ?? defaultStateDir()
    this.binaries = resolveBinaries(opts.binaries, process.env, installedFfmpeg(this.stateDir))
    this.spawn = opts.spawn ?? spawnProcess
    this.registry = new ChildRegistry(join(this.stateDir, 'children.json'), (ok) => {
      this.registryUnavailable = !ok
      this.alert(
        ok ? 'info' : 'error',
        ok ? 'Process tracking restored.' : REGISTRY_FAILURE,
        undefined,
        undefined,
        'storage'
      )
      this.changed()
    })
    this.logs = new LogBook(
      this.redactor,
      opts.logFiles === false
        ? {}
        : {
            dir: join(this.stateDir, 'logs'),
            onFileStatus: (id, ok) => {
              if (ok) this.unavailableLogs.delete(id)
              else this.unavailableLogs.add(id)
              this.alert(
                ok ? 'info' : 'warning',
                ok ? 'Log writes resumed.' : LOG_FAILURE,
                id,
                undefined,
                'storage'
              )
            }
          },
      (log) => this.send({ type: 'log', log })
    )
    this.monitors = new MonitorManager({
      ffmpeg: () => this.binaries.ffmpeg,
      spawn: this.spawn,
      resolve: (nodeId) => this.previewTarget(nodeId),
      ...(opts.monitorTimings ? { timings: opts.monitorTimings } : {}),
      onSpawn: (pid) => this.registry.add({ pid, startedAt: Date.now(), binary: this.binaries.ffmpeg ?? '' }),
      onExit: (pid) => {
        if (pid !== undefined) this.registry.remove(pid)
      },
      log: (line) => this.logs.write('monitor', 'engine', line),
      redact: (text) => this.redactor.redact(text)
    })
    // Last line of defence: if this process exits for any reason, take the children with it.
    process.on('exit', this.killOnExit)
  }

  /** Subscribe to engine events. Returns an unsubscribe function. */
  on(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Clean up after a previous run that died without stopping its children. Safe to call more than once. */
  init(): Promise<number> {
    if (this.shutdownTask) return Promise.reject(new Error('This engine has shut down.'))
    this.initialized ??= this.initialize().catch((err: unknown) => {
      this.initialized = null
      throw err
    })
    return this.initialized
  }

  private async initialize(): Promise<number> {
    const release = await claimStateDir(this.stateDir)
    try {
      const killed = await reapOrphans(
        join(this.stateDir, 'children.json'),
        this.opts.inspector ?? systemInspector
      )
      this.releaseStateDir = release
      if (killed.length > 0)
        this.logs.write('engine', 'engine', `cleaned up ${killed.length} process(es) left by a previous run`)
      return killed.length
    } catch (err) {
      await release()
      throw err
    }
  }

  private async detectRtmp(): Promise<void> {
    if (!this.binaries.ffmpeg) return
    // Cached alongside the other build capabilities. Preflight supplies the diagnostic on failure.
    try {
      this.enhancedRtmp = (await probeFfmpeg(this.binaries.ffmpeg)).enhancedRtmp
    } catch {
      /* reported by preflight */
    }
  }

  /** An opaque ID for the state an operator reviewed, stable across telemetry and automatic switches. */
  get planId(): string {
    return this.appliedId
  }

  private stale(expected: string | undefined): boolean {
    return expected !== undefined && expected !== this.appliedId
  }

  /** Dry run: compile a document and report what applying it would change. Starts and stops nothing. */
  plan(rawDoc: unknown, secrets: Secrets = this.secrets): PlanResult {
    const parsed = parseDoc(rawDoc)
    if (!parsed.ok)
      return { plan: { hubPaths: [], workers: [], diagnostics: [] }, diagnostics: parsed.diagnostics }
    // Blocks that are switched off stay off across an edit, so they are no part of what it changes.
    const off = offNodes(parsed.doc, this.run)
    const plan = compile(parsed.doc, {
      held: new Set(off.keys()),
      enhancedRtmp: this.enhancedRtmp,
      files: this.files
    })
    return this.describePlan(parsed.doc, plan, off, secrets, plan.diagnostics)
  }

  private describePlan(
    doc: PipelineDoc,
    plan: RunPlan,
    off: ReadonlyMap<string, OffReason>,
    secrets: Secrets,
    diagnostics: Diagnostic[]
  ): PlanResult {
    if (hasErrors(plan.diagnostics)) return { plan, diagnostics }
    try {
      const running = withoutOff(plan, off)
      const setup = this.buildSetup(running, secrets, this.runtime ?? PLACEHOLDER_RUNTIME)
      return {
        plan,
        diagnostics,
        diff: this.compare(this.identify(running, secrets, setup), doc, plan, off)
      }
    } catch {
      // A secret is missing, so identities cannot be computed. preflight() reports which.
      return { plan, diagnostics }
    }
  }

  /**
   * Compile and run every pre-start check, without starting anything. `outputs: 'hold'` asks what
   * would stand in the way of starting with the outputs held; while a pipeline runs, the blocks
   * that are off in it are the ones excused, whatever is asked.
   */
  async preflight(
    rawDoc: unknown,
    secrets: Secrets = {},
    outputs: RunState['outputs'] = 'run'
  ): Promise<Diagnostic[]> {
    return (await this.reviewPlan(rawDoc, secrets, outputs)).diagnostics
  }

  /** The editor needs the commands and diff from the same file inspection as the diagnostics. */
  async reviewPlan(
    rawDoc: unknown,
    secrets: Secrets,
    outputs: RunState['outputs'] = 'run'
  ): Promise<PlanResult> {
    const parsed = parseDoc(rawDoc)
    if (!parsed.ok)
      return { plan: { hubPaths: [], workers: [], diagnostics: [] }, diagnostics: parsed.diagnostics }
    const off = offNodes(parsed.doc, this.current ? this.run : { outputs, overrides: new Map() })
    const { plan, diagnostics } = await this.checkedPlan(parsed.doc, secrets, off, false)
    return this.describePlan(parsed.doc, plan, off, secrets, diagnostics)
  }

  /** Preflight and Apply must plan the same transport and tracks. Stopping a block must
   * still work after a disk has gone away, without inspecting the source again. */
  private async checkedPlan(
    doc: PipelineDoc,
    secrets: Secrets,
    off: ReadonlyMap<string, OffReason>,
    stopOnly: boolean
  ) {
    if (!stopOnly) await this.detectRtmp()
    const opts = { held: new Set(off.keys()), enhancedRtmp: this.enhancedRtmp }
    let files: CheckedFiles = stopOnly ? this.files : new Map()
    let plan = compile(doc, { ...opts, files })
    if (stopOnly || hasErrors(plan.diagnostics)) return { plan, diagnostics: plan.diagnostics, files }

    const ffmpeg = this.binaries.ffmpeg
    const diagnostics: Diagnostic[] = []
    if (ffmpeg && doc.nodes.some((n) => n.type === 'input.file')) {
      const headers = await checkFiles(doc, plan, this.files, (args) => this.probe(ffmpeg, args))
      files = headers.files
      diagnostics.push(...headers.diagnostics)
      if (files.size) plan = compile(doc, { ...opts, files })
    }
    diagnostics.push(...plan.diagnostics)
    if (!hasErrors(diagnostics))
      diagnostics.push(...softenOff(await preflight(doc, plan, this.preflightContext(secrets)), off))
    return { plan, diagnostics, files }
  }

  /**
   * Make what is running match `rawDoc`. From idle this starts the pipeline;
   * while running it applies an edit, touching only the workers whose
   * definition changed. If the document cannot run, nothing is changed.
   *
   * `outputs: 'hold'` counts only when starting: inputs and encoders run, so every block can be
   * looked at, and no output sends anything until `setRunning` starts it. An edit applied to a
   * running pipeline keeps whatever is off, off.
   */
  apply(
    rawDoc: unknown,
    secrets: Secrets = {},
    opts: {
      outputs?: RunState['outputs']
      /** Blocks already switched on or off by hand, when bringing back an earlier run. Start only. */
      overrides?: Readonly<Record<string, boolean>>
      expectedPlanId?: string
    } = {}
  ): Promise<ApplyResult> {
    return this.exclusive(async () => {
      if (this.stale(opts.expectedPlanId))
        return {
          ok: false,
          diagnostics: [{ severity: 'error', code: 'engine.stalePlan', message: PLAN_CHANGED }]
        }
      try {
        await this.init()
      } catch (err) {
        return this.reject([
          {
            severity: 'error',
            code: 'engine.stateUnavailable',
            message: err instanceof Error ? err.message : 'Could not open the engine state directory.'
          }
        ])
      }
      const parsed = parseDoc(rawDoc)
      if (!parsed.ok) return this.reject(parsed.diagnostics)
      const run: RunState = this.current
        ? switchBlocks(parsed.doc, this.run, {})
        : switchBlocks(
            parsed.doc,
            { outputs: opts.outputs ?? 'run', overrides: new Map(Object.entries(opts.overrides ?? {})) },
            {}
          )
      return this.converge(parsed.doc, { ...secrets }, run, true)
    })
  }

  /**
   * Start or stop single encoders and outputs of the running pipeline. Only the processes of those
   * blocks, and of blocks left with nothing to read, are touched; everything else keeps its process.
   * `allOutputs` ends a hold: every output that is off starts. One that cannot start yet (it has
   * no address, or no key) is left off and named in `skipped`, and the others start all the same.
   *
   * It acts on the pipeline as last applied, not on edits waiting to be applied. Keys already in
   * use are kept as they are, so a key changed since does not restart a block nobody touched; a
   * block being started gets the key as it is now.
   */
  setRunning(
    change: {
      on?: readonly string[]
      off?: readonly string[]
      allOutputs?: boolean
      expectedPlanId?: string | undefined
    },
    secrets: Secrets = this.secrets
  ): Promise<ApplyResult> {
    return this.exclusive(async () => {
      const refuse = (code: string, message: string, nodeId?: string): ApplyResult => ({
        ok: false,
        diagnostics: [{ severity: 'error', code, message, ...(nodeId ? { nodeId } : {}) }]
      })
      if (this.stale(change.expectedPlanId)) return refuse('engine.stalePlan', PLAN_CHANGED)
      const doc = this.doc
      if (!doc || !this.current) return refuse('run.notRunning', 'The pipeline is not running')
      for (const id of [...(change.on ?? []), ...(change.off ?? [])]) {
        if (!doc.nodes.some((n) => n.id === id))
          return refuse('run.unknownBlock', `There is no block "${id}" in the running pipeline`)
        if (!canSwitch(doc, id))
          return refuse(
            'run.cannotSwitch',
            `${this.nameOf(id)} cannot be started or stopped by itself: only encoders and outputs can`,
            id
          )
      }
      const inUse = new Set(secretsUsedByPlan(this.current.plan).keys())
      const kept = Object.fromEntries(Object.entries(this.secrets).filter(([id]) => inUse.has(id)))
      const use = { ...secrets, ...kept }
      let next = switchBlocks(doc, this.run, change)
      // Stopping cannot introduce a new source or destination. A missing file or disconnected
      // device elsewhere must not block an operator from taking an output off air.
      const stopOnly = !!change.off?.length && !change.on?.length && !change.allOutputs
      let result = await this.converge(doc, use, next, false, stopOnly)
      if (!change.allOutputs) return result

      // One unfinished destination must not keep the finished ones from going out. Whatever stands
      // in the way of an output that was off keeps that output off; anything else is a refusal.
      const wasOff = this.off
      const skipped: string[] = []
      while (!result.ok) {
        const errors = result.diagnostics.filter((d) => d.severity === 'error')
        const notReady = errors.flatMap((d) =>
          d.nodeId !== undefined && wasOff.get(d.nodeId) === 'self' && !skipped.includes(d.nodeId)
            ? [d.nodeId]
            : []
        )
        if (notReady.length === 0 || notReady.length < errors.length) return result
        skipped.push(...new Set(notReady))
        next = switchBlocks(doc, next, { off: skipped })
        result = await this.converge(doc, use, next, false)
      }
      return skipped.length > 0 ? { ...result, skipped: skipped.sort() } : result
    })
  }

  /**
   * What it would take to bring this run back after a restart: the pipeline as last applied, and
   * which blocks the operator has switched off. Null while nothing runs. Holds no secret values.
   */
  running(): { doc: PipelineDoc; outputs: RunState['outputs']; overrides: Record<string, boolean> } | null {
    if (!this.doc || !this.current) return null
    const nodes = this.doc.nodes.map(({ label: _old, ...n }) => {
      const label = this.names.get(n.id)
      return label ? { ...n, label } : n
    })
    return {
      doc: { ...this.doc, nodes },
      outputs: this.run.outputs,
      overrides: Object.fromEntries(this.run.overrides)
    }
  }

  /** Tell the engine what blocks are called now, for its messages. Restarts nothing. */
  rename(names: Readonly<Record<string, string>>, expectedPlanId?: string): void {
    if (this.stale(expectedPlanId)) return
    this.names = new Map(Object.entries(names).filter(([, name]) => name.trim() !== ''))
  }

  /**
   * Make what is running match a document and a run state. `record` is false for a start or stop
   * of single blocks: if that is refused, the pipeline's own diagnostics are left as they were.
   */
  private async converge(
    doc: PipelineDoc,
    secrets: Secrets,
    run: RunState,
    record: boolean,
    stopOnly = false
  ): Promise<ApplyResult> {
    const refuse = (found: Diagnostic[]): ApplyResult =>
      record ? this.reject(found) : { ok: false, diagnostics: found }
    const off = offNodes(doc, run)
    const { plan, diagnostics, files } = await this.checkedPlan(doc, secrets, off, stopOnly)
    if (hasErrors(diagnostics)) return refuse(diagnostics)

    const running = withoutOff(plan, off)
    if (record) this.diagnostics = diagnostics
    const starting = !this.current
    this.setStatus('applying')
    try {
      this.runtime ??= await allocateRuntime()
      const setup = this.buildSetup(running, secrets, this.runtime)
      const desired = this.identify(running, secrets, setup)
      const diff = this.compare(desired, doc, plan, off)
      await this.reconcile(doc, running, secrets, setup, desired, diff, {
        full: plan,
        files,
        run,
        off,
        record,
        stopOnly
      })
      this.setStatus('running')
      if (starting)
        this.note(run.outputs === 'hold' ? 'Started in preview with outputs held.' : 'Pipeline started.')
      else if (record) this.note('Pipeline changes applied.')
      else
        for (const action of ['stop', 'start'] as const) {
          for (const w of diff[action])
            this.note(
              `${this.nameOf(w.nodeIds.at(-1) ?? w.id)} ${action === 'stop' ? 'stopped by operator' : 'started by operator'}.`,
              w.id,
              w.nodeIds
            )
        }
      return { ok: true, diagnostics, diff }
    } catch (err) {
      if (!this.current) {
        await this.hub?.stop()
        this.hub = null
        this.runtime = null
      }
      this.setStatus(this.current ? 'running' : 'idle')
      return refuse([
        ...diagnostics,
        {
          severity: 'error',
          code: 'apply.failed',
          message: `Could not apply the pipeline: ${this.redactor.redact(err instanceof Error ? err.message : String(err))}`
        }
      ])
    }
  }

  /**
   * The live diff cannot see a held destination. Changing its address, adding another output or
   * editing a stopped encoder must still offer Apply. Otherwise Start would use the old document.
   * Include the full worker spec for filters folded into a stopped encoder, and the original config
   * and connections for unfinished outputs whose worker cannot even be compiled yet.
   */
  private compare(
    desired: IdentifiedPlan,
    doc: PipelineDoc,
    full: RunPlan,
    off: ReadonlyMap<string, OffReason>
  ): PlanDiff {
    const diff = diffPlans(this.current, desired)
    if (!this.doc || !this.full) return diff
    if (doc.id !== this.doc.id) diff.documentChanged = true
    if (!off.size && !this.off.size) return diff
    const candidates = new Set([...off.keys(), ...this.off.keys()])
    const identity = (pipeline: PipelineDoc, plan: RunPlan) => {
      const specs = new Map(plan.workers.map((w) => [w.nodeIds.at(-1), w.specHash]))
      const inputs = new Map<string, string[][]>()
      for (const e of pipeline.edges) {
        if (!candidates.has(e.target)) continue
        inputs.set(e.target, [...(inputs.get(e.target) ?? []), [e.source, e.targetHandle ?? '']])
      }
      const hashes = new Map<string, string>()
      for (const n of pipeline.nodes) {
        if (!candidates.has(n.id)) continue
        hashes.set(n.id, hashOf([n.type, n.config, inputs.get(n.id), specs.get(n.id)]))
      }
      return hashes
    }
    const before = identity(this.doc, this.full)
    const after = identity(doc, full)
    const settings = new Set(diff.settings)
    for (const id of candidates) {
      // A hold or release on a present node is already reflected by the running diff.
      if (before.has(id) && after.has(id) && off.has(id) !== this.off.has(id)) continue
      if (before.get(id) !== after.get(id)) settings.add(id)
    }
    if (settings.size) diff.settings = [...settings].sort()
    return diff
  }

  private async reconcile(
    doc: PipelineDoc,
    plan: RunPlan,
    secrets: Secrets,
    setup: HubSetup,
    desired: IdentifiedPlan,
    diff: PlanDiff,
    state: {
      full: RunPlan
      files: CheckedFiles
      run: RunState
      off: ReadonlyMap<string, OffReason>
      record: boolean
      stopOnly: boolean
    }
  ): Promise<void> {
    // A password inside a URL is percent-encoded there, and ffmpeg echoes URLs: mask that form too.
    // Old workers can still emit the previous key as they stop. A failed slate render must not
    // unmask the show still on air. Keep both sets until the whole edit has settled.
    this.redactor.setCredentials([
      ...Object.values(this.secrets),
      ...Object.values(secrets),
      setup.endpoints.pass
    ])
    if (!state.stopOnly) {
      await Promise.all(
        plan.hubPaths
          .filter((p) => p.slate)
          .map((p) => ensureSlate(p.slate!, this.slateDir, this.binaries.ffmpeg!))
      )
      if (!(await filesUnchanged(state.files)))
        throw new Error(
          'A recording changed or disappeared during preflight. Check the file before applying.'
        )
    }

    // Keep the current workers and applied state intact until the hub accepts the new setup.
    // A timeout must never turn a non-serving hub into a successful Start.
    this.hub ??= this.createHub()
    const unchanged =
      this.setup &&
      this.setup.apiPort === setup.apiPort &&
      hashOf([this.setup.global, this.setup.paths]) === hashOf([setup.global, setup.paths])
    if (!unchanged) await this.hub.apply(setup)
    if (
      !(state.stopOnly && unchanged) &&
      !(await this.hub.whenReady(this.opts.hubReadyTimeoutMs ?? 15_000))
    ) {
      if (this.setup) await this.hub.apply(this.setup)
      throw new Error(
        'The media hub did not confirm the requested settings. Check its log and listener ports.'
      )
    }
    await this.stopWorkers([...diff.stop, ...diff.restart].map((w) => w.id))
    this.doc = doc
    this.files = state.files
    this.appliedId = randomBytes(16).toString('hex')
    if (state.record)
      this.names = new Map(doc.nodes.flatMap((n) => (n.label ? [[n.id, n.label] as const] : [])))
    this.secrets = secrets
    this.setup = setup
    this.current = desired
    this.full = state.full
    this.run = state.run
    this.off = state.off
    // Set manual switch positions before first spawn. A held backup must never start on main.
    this.evaluateSwitches(performance.now())
    const toStart = new Set([...diff.start, ...diff.restart].map((w) => w.id))
    for (const w of plan.workers) {
      if (!toStart.has(w.id)) continue
      const worker = this.createWorker(w, setup, secrets)
      this.workers.set(w.id, worker)
      worker.start()
    }
    // A preview may be open on a block this change added, removed or moved to another stream.
    this.redactor.setCredentials([...Object.values(secrets), setup.endpoints.pass])
    this.monitors.refresh()
  }

  /** Stop the pipeline: every worker, then the hub. */
  stop(expectedPlanId?: string): Promise<void> {
    return this.exclusive(async () => {
      if (this.stale(expectedPlanId)) throw new Error(PLAN_CHANGED)
      if (this.status === 'idle') return
      this.setStatus('stopping')
      // Previews first: they read the hub, and nothing may be left running once this returns.
      await this.monitors.settle()
      await this.stopWorkers([...this.workers.keys()])
      await this.hub?.stop()
      this.hub = null
      this.current = null
      this.full = null
      this.run = RUN_EVERYTHING
      this.off = new Map()
      this.setup = null
      this.doc = null
      this.files = new Map()
      this.appliedId = randomBytes(16).toString('hex')
      this.runtime = null
      this.secrets = {}
      this.redactor.setSecrets([])
      this.pathBytes.clear()
      this.upstream.clear()
      this.stalledInputs.clear()
      this.switchStates.clear()
      this.standbyChecks.clear()
      this.switched.clear()
      this.onBackupDestination.clear()
      this.alarms.clear()
      this.alarmsTold.clear()
      this.lastMediaPoll = undefined
      this.lostFeeds.clear()
      this.hubInterrupted = false
      this.setStatus('idle')
      this.note('Pipeline stopped.')
      this.monitors.refresh()
    })
  }

  /** Stop everything and release resources. The engine cannot be used afterwards. */
  shutdown(): Promise<void> {
    this.shutdownTask ??= this.close()
    return this.shutdownTask
  }

  private async close(): Promise<void> {
    await this.initialized?.catch(() => {})
    for (const probe of this.probes) probe.kill('SIGKILL')
    this.installing?.abort.abort()
    await this.installing?.done.catch(() => {})
    await this.monitors.close()
    await this.stop()
    process.off('exit', this.killOnExit)
    await this.logs.close()
    await this.releaseStateDir?.()
  }

  /** Restart one worker now, skipping backoff. */
  restartWorker(id: string, expectedPlanId?: string): boolean {
    if (this.stale(expectedPlanId) || this.status !== 'running') return false
    const worker = this.workers.get(id)
    if (!worker) return false
    this.note('Operator requested a restart.', id, worker.snapshot().nodeIds)
    worker.restartNow()
    return true
  }

  logTail(workerId: string, count?: number): LogLine[] {
    return this.logs.tail(workerId, count)
  }

  /**
   * Watch a block: small pictures and audio levels of the stream it carries, for as long as the
   * returned function has not been called. A preview stays open across Start and Stop, and says
   * through `sink.status` when there is nothing to show. Costs one small decode while open.
   */
  openPreview(nodeId: string, sink: PreviewSink): () => void {
    return this.monitors.open(nodeId, sink)
  }

  /**
   * Ask an input's source what tracks it holds, so they can be chosen before anything runs.
   *
   * Takes a block's type and settings, exactly what a document holds for it, and runs ffprobe on
   * arguments that block builds: nothing here is a command from outside. A source that cannot be
   * reached is an answer (`ok: false`), not an error. `nodeId` says which block of the running
   * pipeline this is, so a source that serves one reader at a time is left alone while in use.
   */
  async probeSource(
    type: string,
    rawConfig: unknown,
    secrets: Secrets = {},
    nodeId?: string
  ): Promise<ProbeReply> {
    const fail = (error: string): ProbeReply => ({ ok: false, error })
    const block = getBlock(type)
    if (!block?.probe) return fail('This kind of block has no source to look at')
    const config = block.config.safeParse(rawConfig)
    if (!config.success) return fail('Fill in the settings above first')
    const plan = block.probe(config.data)
    const inUse =
      nodeId !== undefined &&
      this.getSnapshot().workers.some(
        (w) => w.nodeIds.includes(nodeId) && w.state !== 'stopped' && w.state !== 'completed'
      )
    if (plan.exclusive && inUse) {
      return fail(
        'The running pipeline is using this source, and it serves one reader at a time. Stop the pipeline to detect its tracks'
      )
    }
    const ffmpeg = this.binaries.ffmpeg
    if (!ffmpeg) return fail('ffmpeg was not found')
    let input: string[]
    try {
      input = resolveArgv(plan.input, { hub: NO_HUB, secrets }).argv
    } catch {
      return fail('A password or key this block uses has not been entered yet')
    }
    // ffprobe echoes addresses in its errors, so what it says is masked like any log line.
    const redactor = new Redactor()
    redactor.setCredentials(Object.values(secrets))

    try {
      const source = parseProbe(await this.probe(ffmpeg, probeArgs(input)))
      if (!source.video && source.audio.length === 0) return fail('No picture or sound was found there')
      return { ok: true, source }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return fail(/ENOENT/.test(message) ? 'ffprobe was not found beside ffmpeg' : redactor.redact(message))
    }
  }

  private async probe(ffmpeg: string, args: string[]): Promise<string> {
    if (this.shutdownTask) throw new Error('This engine has shut down.')
    const run = runProbe(ffprobeBeside(ffmpeg), args, this.opts.probeTimeoutMs ?? 15_000)
    this.probes.add(run.child)
    try {
      return await run.result
    } finally {
      this.probes.delete(run.child)
    }
  }

  /** Whether there is an FFmpeg this engine can use, and what it could install if not. */
  async ffmpegStatus(): Promise<FfmpegStatus> {
    const ffmpeg = this.binaries.ffmpeg
    // A path the user set by hand would win again at the next launch, so installing would not help.
    const chosen = this.opts.binaries?.ffmpeg ?? process.env.COIL_FFMPEG
    const offered = canInstallFfmpeg() && !chosen && (!ffmpeg || ffmpeg !== installedFfmpeg(this.stateDir))
    const base = {
      minimum: MIN_FFMPEG_MAJOR,
      ...(offered ? { offer: { version: FFMPEG_BUILD.version, bytes: FFMPEG_BUILD.bytes } } : {})
    }
    if (!ffmpeg) return { state: 'missing', ...base }
    try {
      const { version, major } = await probeFfmpeg(ffmpeg)
      if (major < MIN_FFMPEG_MAJOR) return { state: 'old', version, ...base }
      const complete = existsSync(ffprobeBeside(ffmpeg))
      return { state: complete ? 'ready' : 'broken', version, ...base }
    } catch {
      return { state: 'broken', ...base }
    }
  }

  /**
   * Install the pinned FFmpeg build and use it from here on, without a restart. Only while nothing
   * runs: a pipeline must not have some workers on one build and some on another.
   */
  async installFfmpeg(onProgress: (progress: FfmpegInstall) => void): Promise<void> {
    if (this.installing) throw new InstallError('FFmpeg is already being installed.')
    if (this.shutdownTask) throw new InstallError('Coil is closing.')
    if (this.status !== 'idle') throw new InstallError('Stop the pipeline before installing FFmpeg.')
    if (!(await this.ffmpegStatus()).offer)
      throw new InstallError('Coil cannot install FFmpeg on this computer.')
    // Looking took a moment: ask again what may have changed meanwhile.
    if (this.installing || this.shutdownTask) throw new InstallError('FFmpeg was not installed.')
    const abort = new AbortController()
    const done = this.fetchFfmpeg(abort.signal, onProgress).finally(() => (this.installing = null))
    this.installing = { abort, done }
    return done
  }

  private async fetchFfmpeg(
    signal: AbortSignal,
    onProgress: (progress: FfmpegInstall) => void
  ): Promise<void> {
    const ffmpeg = await installFfmpeg({ stateDir: this.stateDir, signal, onProgress })
    try {
      await probeFfmpeg(ffmpeg)
    } catch {
      throw new InstallError('FFmpeg was installed, but Windows did not let it run.')
    }
    if (this.status !== 'idle') return // Used from the next launch.
    this.binaries.ffmpeg = ffmpeg
    this.logs.write('engine', 'engine', `installed FFmpeg ${FFMPEG_BUILD.version}`)
  }

  /** The cameras, capture cards and audio inputs on this computer that a capture input can use. */
  listDevices(): Promise<CaptureDevices> {
    return listCaptureDevices(this.binaries.ffmpeg)
  }

  /** A listener output of the running plan: where it listens, what it serves, and which secret is its key. */
  listenerInfo(
    nodeId: string
  ): { port: number; exposure: 'local' | 'lan'; path: string; keyId: string } | undefined {
    for (const p of this.current?.plan.hubPaths ?? []) {
      const serve = p.serve?.find((s) => s.nodeId === nodeId)
      if (serve) return { port: serve.port, exposure: serve.exposure, path: p.name, keyId: serve.key.$secret }
    }
    return undefined
  }

  /** Id of the secret an ingest block's stream key refers to, while that block is part of the running plan. */
  ingestKeyId(nodeId: string): string | undefined {
    return this.current?.plan.hubPaths.find((p) => p.nodeId === nodeId)?.ingest?.key.$secret
  }

  /** Return only an address for an active block, using its applied key. A vault edit is pending
   * until Apply. Keep this separate from snapshots, logs and command previews. */
  activeIngestAddress(nodeId: string, lanHost: () => string) {
    const info = this.setup?.ingests.find((i) => i.nodeId === nodeId)
    const id = this.ingestKeyId(nodeId)
    const key = id ? this.secrets[id] : undefined
    return info && key ? ingestAddress(info, info.exposure === 'lan' ? lanHost() : '127.0.0.1', key) : null
  }

  activeListenerAddress(nodeId: string, lanHost: () => string) {
    const info = this.listenerInfo(nodeId)
    const key = info ? this.secrets[info.keyId] : undefined
    if (!info || !key) return null
    const host = info.exposure === 'lan' ? lanHost() : '127.0.0.1'
    return { url: listenerAddress({ nodeId, port: info.port }, info.path, host, key) }
  }

  /** The commands a plan would run, with secrets and credentials masked. */
  describeCommands(plan: RunPlan): { id: string; label: string; command: string[] }[] {
    return plan.workers.map((w) => ({
      id: w.id,
      label: w.label,
      command: ['ffmpeg', ...FFMPEG_PREFIX, ...displayArgv(w.argv, this.setup?.endpoints)]
    }))
  }

  /** Complete current state. A client that reconnects needs nothing else to draw a correct UI. */
  getSnapshot(): EngineSnapshot {
    // Plan order (sources, encoders, outputs), not the order workers happened to be (re)created in.
    const order = new Map((this.current?.plan.workers ?? []).map((w, i) => [w.id, i]))
    const workers = [...this.workers.values()]
      .map((w) => w.snapshot())
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    const snapshot: EngineSnapshot = {
      revision: this.revision,
      planId: this.appliedId,
      status: this.status,
      workers,
      nodes: this.nodeHealth(workers),
      ingests: this.setup?.ingests ?? [],
      incidents: [...this.incidents],
      diagnostics: [
        ...this.diagnostics,
        ...(this.registryUnavailable
          ? [{ severity: 'warning' as const, code: 'engine.registryUnavailable', message: REGISTRY_FAILURE }]
          : []),
        ...(this.unavailableLogs.size
          ? [{ severity: 'warning' as const, code: 'engine.logsUnavailable', message: LOG_FAILURE }]
          : [])
      ]
    }
    if (this.doc && this.current) {
      snapshot.outputs = deliveryOf({
        doc: this.doc,
        plan: this.current.plan,
        nodes: snapshot.nodes,
        flows: this.pathBytes,
        fresh:
          !!this.hub?.ready &&
          this.lastMediaPoll !== undefined &&
          performance.now() - this.lastMediaPoll < Math.max(3000, 3 * (this.opts.hubPollIntervalMs ?? 250)),
        backupSwitch: (id) => this.switchStates.get(id)?.active === 'backup',
        backupServers: this.onBackupDestination,
        sourceQuietMs: SOURCE_STALL_MS
      })
    }
    if (this.doc) snapshot.docId = this.doc.id
    if (this.current && this.run.outputs === 'hold') snapshot.outputsHeld = true
    const hub = this.hub?.snapshot()
    if (hub) snapshot.hub = hub
    return snapshot
  }

  // ----- internals -----

  private get slateDir(): string {
    return join(this.stateDir, 'slates')
  }

  private preflightContext(secrets: Secrets) {
    const held = this.setup
      ? { rtmp: this.setup.endpoints.ports.rtmp, srt: this.setup.endpoints.ports.srt }
      : {}
    const heldUdp = new Set<string>()
    for (const node of this.doc?.nodes ?? []) {
      if (!this.workers.get(`source:${node.id}`)?.pid) continue
      const binding = udpBinding(node)
      if (binding) heldUdp.add(`${binding.host}:${binding.port}`)
    }
    return { binaries: this.binaries, secrets, heldPorts: held, heldUdp }
  }

  /**
   * The hub stream to watch for a block. An input or an encoder is watched at the stream it publishes;
   * a picture or sound block at the output of the encoder it runs in; an output at the stream it sends.
   */
  private previewTarget(nodeId: string): PreviewTarget | null {
    // The whole plan, so that a block that is off can still be looked at: an output that has not
    // been started shows the stream it would send.
    const plan = this.full
    if (!plan || !this.setup || !this.hub || this.status === 'stopping') return null
    let path = plan.hubPaths.find((p) => p.nodeId === nodeId)
    const sw = plan.switches?.find((s) => s.nodeId === nodeId)
    if (sw) {
      // A switch is watched at whichever source it is on: that is what it is passing along.
      const active = this.switchStates.get(sw.nodeId)?.active ?? 'main'
      path = plan.hubPaths.find((p) => p.name === sw[active])
    }
    // A listener output is watched at the stream it serves.
    path ??= plan.hubPaths.find((p) => p.serve?.some((s) => s.nodeId === nodeId))
    if (!path) {
      const worker = plan.workers.find((w) => w.nodeIds.includes(nodeId))
      const name = worker?.kind === 'egress' ? this.readsNow(worker) : worker?.writes
      path = plan.hubPaths.find((p) => p.name === name)
    }
    if (!path) return null
    // An always-available path can be watched even with nothing publishing: it shows its fallback,
    // which is exactly what everything downstream is receiving.
    const ready = this.hub.ready && (path.alwaysAvailable || this.hub.pathState(path.name)?.online === true)
    const endpoints = this.setup.endpoints
    return {
      path: path.name,
      url: hubUrl(endpoints, path.name, 'rtsp', 'read'),
      redactedUrl: hubUrl(endpoints, path.name, 'rtsp', 'read', REDACTED),
      ready,
      ...(ready
        ? {}
        : {
            waitingFor: !this.hub.ready
              ? 'the media hub'
              : path.ingest
                ? 'the encoder to connect'
                : 'the stream to start'
          }),
      ...(path.nodeId !== nodeId ? { shows: path.nodeId } : {})
    }
  }

  private reject(diagnostics: Diagnostic[]): ApplyResult {
    this.diagnostics = diagnostics
    this.changed()
    return { ok: false, diagnostics }
  }

  private buildSetup(plan: RunPlan, secrets: Secrets, runtime: HubRuntime): HubSetup {
    const slateFiles: Record<string, string> = {}
    for (const p of plan.hubPaths)
      if (p.slate) slateFiles[p.name] = join(this.slateDir, slateFileName(p.slate))
    return buildHubSetup({ paths: plan.hubPaths, runtime, secrets, slateFiles })
  }

  /**
   * Identity of each worker and path as it would actually run: the compiled
   * spec, plus what the compiler cannot see (secret values, hub ports).
   * Secret values enter only as digests.
   */
  private identify(plan: RunPlan, secrets: Secrets, setup: HubSetup): IdentifiedPlan {
    const workerHashes: Record<string, string> = {}
    for (const w of plan.workers) {
      workerHashes[w.id] = hashOf([
        w.specHash,
        displayArgv(w.argv, setup.endpoints),
        secretsUsedBy(w).map((id) => digest(secrets[id] ?? ''))
      ])
    }
    const pathHashes: Record<string, string> = {}
    for (const p of plan.hubPaths) pathHashes[p.name] = hashOf(setup.paths[p.name])
    const accessHashes = new Map<string, string>()
    for (const p of plan.hubPaths) {
      if (p.ingest) accessHashes.set(p.nodeId, digest(secrets[p.ingest.key.$secret] ?? ''))
      for (const s of p.serve ?? []) accessHashes.set(s.nodeId, digest(secrets[s.key.$secret] ?? ''))
    }
    return { plan, workerHashes, pathHashes, accessHashes, listenerKey: listenerKeyOf(setup) }
  }

  private createHub(): HubManager {
    const binary = this.binaries.mediamtx!
    return new HubManager({
      binary,
      dir: join(this.stateDir, 'hub'),
      redact: (line) => this.redactor.redact(line),
      spawn: this.spawn,
      pollIntervalMs: this.opts.hubPollIntervalMs ?? 250,
      ...(this.opts.timings ? { timings: this.opts.timings } : {}),
      onChange: () => this.changed(),
      onLog: (stream, line) => this.logs.write('hub', stream, line),
      onPoll: (fresh) => this.onHubPoll(fresh),
      onSpawn: (pid) => this.registry.add({ pid, startedAt: Date.now(), binary }),
      onExit: (pid, exit) => {
        if (pid !== undefined) this.registry.remove(pid)
        this.pathBytes.clear()
        this.stalledInputs.clear()
        if (exit.reason !== 'stopped') {
          this.hubInterrupted = true
          this.alert(
            'error',
            'The media hub stopped unexpectedly. All streams will reconnect as it restarts.',
            'hub',
            undefined,
            'hub'
          )
        }
      }
    })
  }

  private createWorker(w: WorkerPlan, setup: HubSetup, secrets: Secrets): Worker {
    const ffmpeg = this.binaries.ffmpeg!
    // Resolved at every start: behind a Backup switch, which source to read is decided then.
    // An output with a backup destination also decides at each start which of the two to try.
    const resolve = (failures = 0) => {
      const from = this.readsNow(w)
      const redirect = w.reads && from && from !== w.reads ? { [w.reads]: from } : undefined
      const backup = w.backupArgv !== undefined && useBackupDestination(failures)
      const resolved = resolveArgv(backup ? w.backupArgv! : w.argv, {
        hub: setup.endpoints,
        secrets,
        ...(redirect ? { redirect } : {})
      })
      return { ...resolved, backup }
    }
    this.logs.write(w.id, 'engine', `ffmpeg ${[...FFMPEG_PREFIX, ...resolve().redacted].join(' ')}`)
    let previous: WorkerSnapshot['state'] = 'stopped'
    const black = w.alarmTiming && new BlackHold(w.alarmTiming)
    return new Worker({
      id: w.id,
      kind: w.kind,
      label: w.label,
      nodeIds: w.nodeIds,
      command: ffmpeg,
      argv: (failures) => {
        const { argv, backup } = resolve(failures)
        if (backup !== this.onBackupDestination.has(w.id)) {
          if (backup) this.onBackupDestination.add(w.id)
          else this.onBackupDestination.delete(w.id)
          this.logs.write(w.id, 'engine', `now trying the ${backup ? 'backup' : 'main'} destination`)
          this.alert(
            backup ? 'warning' : 'info',
            backup
              ? `${this.titleOf(w)}: the main server could not be reached; trying the backup server`
              : `${this.titleOf(w)}: trying the main server again`,
            w.id,
            w.nodeIds,
            'destination'
          )
        }
        return [...FFMPEG_PREFIX, ...argv]
      },
      restart: w.restart,
      health: 'progress',
      quitInput: 'q',
      redact: (line) => this.redactor.redact(line),
      gate: () => this.gate(w),
      spawn: this.spawn,
      ...(this.opts.timings ? { timings: this.opts.timings } : {}),
      onChange: (s) => {
        if (s.state === 'degraded' && previous !== 'degraded')
          this.alert(
            'warning',
            `${this.titleOf(w)} is falling behind real time. Check the speed and load.`,
            w.id,
            w.nodeIds,
            'overload'
          )
        else if (s.state === 'running' && previous === 'degraded')
          this.alert('info', `${this.titleOf(w)} is keeping up again.`, w.id, w.nodeIds, 'overload')
        else if (s.state === 'running' && previous === 'starting' && s.restarts)
          this.note(`${this.titleOf(w)} resumed after restart.`, w.id, w.nodeIds, 'worker')
        previous = s.state
        this.changed()
      },
      onLog: (stream, line) => {
        this.logs.write(w.id, stream, line)
        if (!w.watch || stream !== 'stderr') return
        const change = parseAlarmLine(line)
        if (change) this.noteAlarm(w, black ? black.read(change, performance.now()) : change)
      },
      onAdvance: (now) => {
        if (black) this.noteAlarm(w, black.advance(now))
      },
      onSpawn: (pid) => this.registry.add({ pid, startedAt: Date.now(), binary: ffmpeg }),
      onExit: (pid, exit) => {
        if (pid !== undefined) this.registry.remove(pid)
        // A watcher that has ended sees nothing; the next one starts with a clean sheet.
        black?.reset()
        this.alarmsTold.delete(w.id)
        if (this.alarms.delete(w.id)) this.changed()
        if (exit.reason === 'stopped') return
        const detail = exit.reason === 'exited' ? (exit.message ?? `exit code ${exit.code}`) : exit.reason
        this.logs.write(w.id, 'engine', `process ended: ${detail}`)
        // Restarted by a Backup switch to read its other source: the switch has already said so.
        if (this.switched.delete(w.id)) return
        // A looping file source ending is routine; anything else is worth telling the user about.
        if (!(w.kind === 'source' && exit.code === 0)) {
          this.alert(
            'warning',
            `${this.titleOf(w)} stopped (${this.redactor.redact(detail)})`,
            w.id,
            w.nodeIds,
            'worker'
          )
        }
      }
    })
  }

  /** Why a worker cannot start yet, in words for the UI, or null if it can. */
  private gate(w: WorkerPlan): string | null {
    if (!this.hub?.ready) return 'the media hub'
    const reads = this.readsNow(w)
    if (!reads) return null
    const standby = w.watch && this.current?.plan.switches?.find((s) => s.standby?.watcher === w.id)
    if (standby && !this.switchInputs(standby).backup.flowing) return 'a live standby source'
    if (w.kind === 'encode' && this.stalledInputs.has(reads))
      return 'media to resume upstream · sending fallback'
    if (this.hub.pathState(reads)?.online) return null
    const path = this.current?.plan.hubPaths.find((p) => p.name === reads)
    // Asked to go out ahead of the show: the path's fallback is there to be read from the start.
    if (path?.alwaysAvailable && path.preRoll) return null
    if (path?.ingest) return 'the encoder to connect'
    return path?.kind === 'stage' ? 'the encoder block upstream' : 'the source upstream'
  }

  /** Update the operator and any switch that uses this detector. */
  private noteAlarm(w: WorkerPlan, change: AlarmChange | AlarmReset | null): void {
    if (!change) return
    const seen = this.alarms.get(w.id) ?? new Set<AlarmKind>()
    if ('reset' in change) {
      // The detectors were restarted: what they had found no longer stands.
      if (!change.reset.some((kind) => seen.has(kind))) return
      for (const kind of change.reset) seen.delete(kind)
    } else {
      if (seen.has(change.kind) === change.active) return
      if (change.active) seen.add(change.kind)
      else seen.delete(change.kind)
      // The end of a black stretch is a change of picture, so a freeze that was running under it has
      // ended too. The freeze detector says so on its own line a moment later; taking it as read here
      // keeps that moment from being announced as a frozen picture that begins and ends at once.
      if (change.kind === 'black' && !change.active) seen.delete('frozen')
    }
    this.alarms.set(w.id, seen)

    // The user is told what the block shows, and told it is over only if they were told it began.
    // A black picture is also a still one, so "frozen" stays unsaid while black is showing.
    if (w.id.startsWith('watch:')) {
      // A switch's own watcher: the switch reports what it does about the fault.
      this.changed()
      return
    }
    const told = this.alarmsTold.get(w.id) ?? new Set<AlarmKind>()
    this.alarmsTold.set(w.id, told)
    const nodeId = w.nodeIds[w.nodeIds.length - 1]!
    for (const kind of [...told]) {
      if (seen.has(kind)) continue
      told.delete(kind)
      this.alert(
        'info',
        `Stream alarm ${this.nameOf(nodeId)}: ${alarmName(kind)} is over`,
        w.id,
        w.nodeIds,
        'alarm'
      )
    }
    for (const kind of activeAlarms(seen)) {
      if (told.has(kind)) continue
      told.add(kind)
      this.alert(
        'warning',
        `Stream alarm ${this.nameOf(nodeId)}: ${alarmName(kind)}`,
        w.id,
        w.nodeIds,
        'alarm'
      )
    }
    this.changed()
  }

  /** A block as messages call it: by the user's name for it if it has one, else by its id. */
  private nameOf(nodeId: string): string {
    return this.names.get(nodeId) ?? nodeId
  }

  /** A worker as messages call it: by the name of the block it belongs to, else by its own label. */
  private titleOf(w: WorkerPlan): string {
    return this.names.get(w.nodeIds.at(-1) ?? '') ?? w.label
  }

  /** The hub path a worker reads right now: its own, or the backup its switch has chosen. */
  private readsNow(w: WorkerPlan): string | undefined {
    if (w.switch && w.backupReads && this.switchStates.get(w.switch)?.active === 'backup')
      return w.backupReads
    return w.reads
  }

  /**
   * Let every Backup switch look at its two sources and, where one changes its mind, restart just
   * the workers that read through it. Behind an encoder that restart is covered by the fallback
   * slate; the outputs after it are not touched.
   */
  private evaluateSwitches(now: number): void {
    const plan = this.current?.plan
    const switches = plan?.switches ?? []
    for (const id of [...this.switchStates.keys()]) {
      if (!switches.some((s) => s.nodeId === id)) this.switchStates.delete(id)
    }
    for (const id of this.standbyChecks.keys()) {
      if (!switches.some((s) => s.nodeId === id && s.standby)) this.standbyChecks.delete(id)
    }
    if (!plan || !this.hub?.ready) return
    for (const sw of switches) {
      // A main source that is connected but black, frozen or silent is no better than one that is gone.
      // Its watcher has already waited out the fault's own time, so the switch does not wait again.
      const { main, backup, fault, backupFault } = this.switchInputs(sw)
      const previous = this.switchStates.get(sw.nodeId) ?? initialSwitch(now)
      let usable = backup.flowing
      if (sw.standby) {
        const prior = this.standbyChecks.get(sw.nodeId)
        const detector = this.workers.get(sw.standby.watcher)
        if (!backup.flowing && prior?.state !== 'offline' && detector?.pid !== undefined) {
          // A detector reading an always-available path would otherwise judge the slate and
          // carry samples from the old sender across a disconnect.
          this.switched.add(sw.standby.watcher)
          detector.restartNow()
        }
        const check = checkStandby(
          prior,
          backup.flowing,
          !!backupFault,
          detector?.snapshot(),
          now,
          sw.standby.checkSec
        )
        this.standbyChecks.set(sw.nodeId, check)
        if (check.state !== prior?.state) {
          if (check.state === 'fault')
            this.alert(
              'warning',
              `Backup switch ${this.nameOf(sw.nodeId)} detected a standby fault (${backupFault})`,
              sw.standby.watcher,
              [sw.nodeId],
              'alarm'
            )
          else if (check.state === 'ready')
            this.note(
              `Backup switch ${this.nameOf(sw.nodeId)} verified the standby picture and sound.`,
              sw.standby.watcher,
              [sw.nodeId],
              'alarm'
            )
          this.changed()
        }
        // A failed detector blocks a new automatic take. Losing the detector alone must not
        // cut away from an active feed or bypass the main source's return hold.
        usable = check.state === 'ready' || (previous.active === 'backup' && check.state === 'checking')
      }
      // A transport timeout can arrive many seconds after the last packet. The configured
      // wait is for the loss itself, never a second wait after the transport notices it.
      const observed =
        previous.active === 'main' && !main.flowing && previous.mainLostAt === undefined
          ? { ...previous, mainLostAt: now - main.quietMs }
          : previous
      const { state, switched } = stepSwitch(
        observed,
        fault ? { ...sw, switchAfterSec: 0 } : sw,
        main.flowing && !fault,
        usable,
        now
      )
      this.switchStates.set(sw.nodeId, state)
      if (!switched) continue
      const readers = plan.workers.filter((w) => w.switch === sw.nodeId)
      for (const w of readers) {
        this.logs.write(w.id, 'engine', `switch ${sw.nodeId}: now reading ${sw[state.active]}`)
        const worker = this.workers.get(w.id)
        if (worker?.pid !== undefined) this.switched.add(w.id)
        if (worker?.currentState === 'waiting') worker.poke()
        else worker?.restartNow()
      }
      this.alert(
        switched === 'main-lost' || switched === 'backup-lost' ? 'warning' : 'info',
        switched === 'main-lost' && fault
          ? `Backup switch ${this.nameOf(sw.nodeId)}: the main source has a fault (${fault}); now using the backup`
          : `Backup switch ${this.nameOf(sw.nodeId)}: ${SWITCH_MESSAGES[switched]}`,
        undefined,
        [sw.nodeId],
        'switch'
      )
      this.changed()
    }
  }

  /** Use the same evidence for the decision and for the operator's display. */
  private switchInputs(sw: SwitchPlan) {
    const hold = sw.switchAfterSec * 1000
    const availableMs = Math.min(hold, SOURCE_STALL_MS)
    const main = signalOf(sw.main, this.pathBytes, this.upstream, availableMs)
    const backup = signalOf(sw.backup, this.pathBytes, this.upstream, availableMs)
    const seen = sw.watcher ? this.alarms.get(sw.watcher) : undefined
    const fault = seen && seen.size > 0 ? describeAlarms(seen).toLowerCase() : undefined
    const standby = sw.standby ? this.alarms.get(sw.standby.watcher) : undefined
    const backupFault = standby?.size ? describeAlarms(standby).toLowerCase() : undefined
    return { main, backup, fault, backupFault }
  }

  private switchHealth(sw: SwitchPlan, now: number): NodeHealth {
    if (!this.hub?.ready) return { nodeId: sw.nodeId, state: 'waiting', detail: 'Waiting for the media hub' }
    const state = this.switchStates.get(sw.nodeId) ?? initialSwitch(now)
    const { main, backup, fault, backupFault } = this.switchInputs(sw)
    const mainOnline = main.flowing && !fault
    const backupOnline =
      backup.flowing && !backupFault && (!sw.standby || this.standbyChecks.get(sw.nodeId)?.state === 'ready')
    const backupIssue =
      !backup.flowing || backupOnline
        ? undefined
        : backupFault
          ? `Backup has a fault (${backupFault})`
          : 'Checking backup picture and sound'
    const flowing = state.active === 'main' ? mainOnline : backupOnline
    return {
      nodeId: sw.nodeId,
      selection: {
        label: this.nameOf(sw.nodeId),
        active: state.active,
        mode: sw.mode,
        mainReady: mainOnline,
        backupReady: backupOnline
      },
      // Passing a live source on is "running"; on its backup it is doing its job, but is worth a look.
      state: !flowing ? 'waiting' : state.active === 'backup' ? 'degraded' : 'running',
      detail: describeSwitch(
        state,
        fault ? { ...sw, switchAfterSec: 0 } : sw,
        mainOnline,
        backupOnline,
        now,
        main.stalled ? 'no media arriving' : fault,
        backupIssue
      )
    }
  }

  private async stopWorkers(ids: string[]): Promise<void> {
    await Promise.all(
      ids.map(async (id) => {
        const worker = this.workers.get(id)
        if (!worker) return
        await worker.stop()
        this.workers.delete(id)
        this.switched.delete(id)
        this.onBackupDestination.delete(id)
      })
    )
  }

  /** If packets dry up while a publisher is still connected, let the stage play its own matching
   * slate. A disconnect with a working source fallback needs no restart. A switch can still choose
   * a healthy backup on its configured schedule, independent of this earlier transport protection. */
  private protectStages(): void {
    const plan = this.current?.plan
    if (!plan || this.status !== 'running') return
    const stalled = new Set(
      plan.hubPaths
        .filter((p) => {
          const flow = this.pathBytes.get(p.name)
          return p.kind === 'src' && p.alwaysAvailable && flow?.online && flow.quietMs >= SOURCE_STALL_MS
        })
        .map((p) => p.name)
    )
    for (const name of this.stalledInputs) {
      if (stalled.has(name)) continue
      this.stalledInputs.delete(name)
      const path = plan.hubPaths.find((p) => p.name === name)
      if (path && this.pathBytes.get(name)?.online)
        this.alert(
          'info',
          `${this.nameOf(path.nodeId)} is receiving media again`,
          undefined,
          [path.nodeId],
          'signal'
        )
    }
    for (const name of stalled) {
      if (this.stalledInputs.has(name)) continue
      this.stalledInputs.add(name)
      const path = plan.hubPaths.find((p) => p.name === name)!
      this.alert(
        'warning',
        `${this.nameOf(path.nodeId)} is connected but no media is arriving`,
        undefined,
        [path.nodeId],
        'signal'
      )
      for (const w of plan.workers) {
        if (w.kind !== 'encode' || this.readsNow(w) !== name) continue
        const worker = this.workers.get(w.id)
        if (worker?.currentState !== 'running' && worker?.currentState !== 'degraded') continue
        this.logs.write(w.id, 'engine', 'Input stopped delivering media. Holding on the fallback slate.')
        this.switched.add(w.id)
        worker.restartNow()
      }
    }
  }

  private onHubPoll(fresh: boolean): void {
    if (fresh && this.hub?.ready) {
      const now = performance.now()
      this.lastMediaPoll = now
      if (this.hubInterrupted) {
        this.hubInterrupted = false
        this.note('The media hub is responding again.', 'hub', undefined, 'hub')
      }
      const next = new Map<string, PathFlow>()
      for (const p of this.current?.plan.hubPaths ?? []) {
        const sample = this.hub.pathState(p.name) ?? { online: false, bytesReceived: 0 }
        const previous = this.pathBytes.get(p.name)
        const flow = observeFlow(previous, sample, now)
        next.set(p.name, flow)
        if (this.status === 'running' && p.kind === 'src' && p.ingest) {
          if (previous?.online && !flow.online) {
            this.lostFeeds.add(p.name)
            if (!this.stalledInputs.has(p.name))
              this.alert('warning', `${this.nameOf(p.nodeId)} disconnected.`, undefined, [p.nodeId], 'signal')
          } else if (flow.online && flow.bytes > 0 && this.lostFeeds.delete(p.name)) {
            this.alert(
              'info',
              `${this.nameOf(p.nodeId)} is receiving media again.`,
              undefined,
              [p.nodeId],
              'signal'
            )
          }
        }
      }
      for (const name of this.lostFeeds) if (!next.has(name)) this.lostFeeds.delete(name)
      this.pathBytes = next
      this.upstream.clear()
      for (const w of this.current?.plan.workers ?? []) {
        const reads = this.readsNow(w)
        if (w.writes && reads) this.upstream.set(w.writes, reads)
      }
      // Resolve switches before waking waiting workers or they may start on the old feed.
      this.evaluateSwitches(now)
      this.protectStages()
      for (const worker of this.workers.values()) worker.poke()
    }
    this.monitors.refresh()
    // Stats ride along on the snapshot, so this is also the 1 Hz stats tick.
    const tick = performance.now()
    if (this.status === 'running' && tick - this.lastStatsAt >= 950) {
      this.lastStatsAt = tick
      this.changed()
    }
  }

  private nodeHealth(workers: WorkerSnapshot[]): Record<string, NodeHealth> {
    const nodes: Record<string, NodeHealth> = Object.create(null) as Record<string, NodeHealth>
    const writes = new Map((this.current?.plan.workers ?? []).map((w) => [w.id, w.writes]))
    for (const w of workers) {
      // What the hub measured arriving on the path this worker publishes, when ffmpeg gave no figure.
      const path = writes.get(w.id)
      const measured = path ? this.pathBytes.get(path)?.kbps : undefined
      const flowing = w.state === 'running' || w.state === 'degraded'
      const stats =
        w.stats && w.stats.bitrateKbps === undefined && measured !== undefined && flowing
          ? { ...w.stats, bitrateKbps: measured }
          : w.stats
      for (const nodeId of w.nodeIds) {
        const health: NodeHealth = { nodeId, state: w.state, workerId: w.id, restarts: w.restarts }
        if (w.runningSince !== undefined) health.runningSince = w.runningSince
        if (stats) health.stats = stats
        const faults = this.alarms.get(w.id)
        if (flowing && faults && faults.size > 0) {
          // The watcher is fine; the stream it watches is not.
          health.state = 'degraded'
          health.alarms = activeAlarms(faults)
          health.detail = describeAlarms(faults)
        } else if (w.state === 'waiting' && w.waitingFor) health.detail = `Waiting for ${w.waitingFor}`
        else if (w.state === 'degraded')
          health.detail = `Below real time · ${stats?.speed?.toFixed(2) ?? '—'}× · ${stats?.dropFrames ?? 0} dropped frames`
        else if (flowing && this.onBackupDestination.has(w.id)) health.detail = 'Sending to the backup server'
        else if (
          // Keep showing why it last failed until it is actually working again: a worker that is
          // mid-retry ("starting") against a dead destination is still failing as far as the user cares.
          (w.state === 'backoff' || w.state === 'failed' || w.state === 'starting') &&
          w.lastExit &&
          w.lastExit.reason !== 'stopped'
        ) {
          health.detail = this.redactor.redact(w.lastExit.message ?? w.lastExit.reason)
        }
        // A filter block that feeds two encoders runs in both: show whichever is worse off.
        const other = nodes[nodeId]
        if (!other || STATE_CONCERN[health.state] >= STATE_CONCERN[other.state]) nodes[nodeId] = health
      }
    }
    // Listener inputs have no worker: their health is the state of their hub path.
    for (const p of this.current?.plan.hubPaths ?? []) {
      if (!p.ingest) continue
      nodes[p.nodeId] = this.ingestHealth(p)
    }
    // Nor have outputs that receivers call in to: theirs is whether there is a stream to hand out.
    for (const p of this.current?.plan.hubPaths ?? []) {
      for (const s of p.serve ?? []) nodes[s.nodeId] = this.listenerHealth(p, s.nodeId)
    }
    // Nor have switches: theirs is which source they are on.
    const now = performance.now()
    for (const sw of this.current?.plan.switches ?? []) nodes[sw.nodeId] = this.switchHealth(sw, now)
    // A block that is switched off says so, whatever else might be said of it.
    for (const [nodeId, why] of this.off) {
      nodes[nodeId] = {
        nodeId,
        state: 'stopped',
        off: why,
        detail:
          why === 'upstream'
            ? 'Off, because what feeds it is stopped'
            : this.run.overrides.get(nodeId) === false
              ? 'Stopped by you'
              : 'Not started yet'
      }
    }
    return nodes
  }

  private listenerHealth(p: HubPathPlan, nodeId: string): NodeHealth {
    if (!this.hub?.ready) return { nodeId, state: 'waiting', detail: 'Waiting for the media hub' }
    if (this.hub.pathState(p.name)?.online)
      return { nodeId, state: 'running', detail: 'Receivers can connect' }
    // An always-available stream is still handed out while its source is away: receivers see the fallback.
    return p.alwaysAvailable
      ? { nodeId, state: 'degraded', detail: 'Receivers are sent the fallback' }
      : {
          nodeId,
          state: 'waiting',
          detail: `Waiting for ${p.kind === 'stage' ? 'the encoder block' : 'the source'} upstream`
        }
  }

  private ingestHealth(p: HubPathPlan): NodeHealth {
    if (!this.hub?.ready) return { nodeId: p.nodeId, state: 'waiting', detail: 'Waiting for the media hub' }
    if (!this.hub.pathState(p.name)?.online) {
      return { nodeId: p.nodeId, state: 'waiting', detail: 'Waiting for the encoder to connect' }
    }
    const kbps = this.pathBytes.get(p.name)?.kbps
    if (this.stalledInputs.has(p.name) || (this.pathBytes.get(p.name)?.quietMs ?? 0) >= 3000) {
      return {
        nodeId: p.nodeId,
        state: 'degraded',
        detail: 'Connected, but no media is arriving',
        stats: { outTimeMs: 0, bitrateKbps: 0 }
      }
    }
    return {
      nodeId: p.nodeId,
      state: 'running',
      ...(kbps !== undefined ? { stats: { outTimeMs: 0, bitrateKbps: kbps } } : {})
    }
  }

  private setStatus(status: EngineStatus): void {
    this.status = status
    this.changed()
  }

  /** Something changed. Bump the revision and send one snapshot for however many changes land this tick. */
  private changed(): void {
    this.revision++
    if (this.emitScheduled) return
    this.emitScheduled = true
    setImmediate(() => {
      this.emitScheduled = false
      this.send({ type: 'snapshot', snapshot: this.getSnapshot() })
    })
  }

  private note(
    message: string,
    workerId?: string,
    nodeIds?: string[],
    kind: Incident['kind'] = 'pipeline',
    severity: Incident['severity'] = 'info'
  ): Incident {
    const entry: Incident = {
      kind,
      severity,
      at: Date.now(),
      message: this.redactor
        .redact(message)
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 400),
      ...(workerId ? { workerId } : {}),
      ...(nodeIds ? { nodeIds } : {})
    }
    this.incidents.push(entry)
    if (this.incidents.length > 64) this.incidents.shift()
    this.logs.write('events', 'engine', `[${severity}] [${kind}] ${entry.message}`)
    this.changed()
    return entry
  }

  private alert(
    severity: Incident['severity'],
    message: string,
    workerId?: string,
    nodeIds?: string[],
    kind: Incident['kind'] = 'pipeline'
  ): void {
    const { kind: _kind, ...entry } = this.note(message, workerId, nodeIds, kind, severity)
    this.send({ type: 'alert', ...entry })
  }

  private send(event: EngineEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // A broken subscriber must not break the engine.
      }
    }
  }

  /** Run one state-changing operation at a time, in order. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => {})
    return run
  }

  private killAllNow(): void {
    for (const worker of this.workers.values()) killPid(worker.pid)
    for (const pid of this.monitors.pids()) killPid(pid)
    for (const probe of this.probes) killPid(probe.pid)
    killPid(this.hub?.snapshot()?.pid)
  }
}

/** How much a state deserves the user's attention, for a block that is part of several workers. */
const STATE_CONCERN: Record<NodeHealth['state'], number> = {
  idle: 0,
  stopped: 0,
  completed: 0,
  running: 1,
  stopping: 2,
  starting: 3,
  waiting: 4,
  degraded: 5,
  backoff: 6,
  failed: 7
}

function killPid(pid: number | undefined): void {
  if (pid === undefined) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

const LOG_FAILURE =
  'Cannot write a worker log. Check disk space and permissions. Recent messages are still available in memory.'

const REGISTRY_FAILURE =
  'Cannot save the process list. Check free disk space and permissions. Crash cleanup may be incomplete.'

const PLACEHOLDER_RUNTIME: HubRuntime = {
  ports: { rtsp: 0, rtmp: 0, srt: 0, api: 0 },
  user: 'engine',
  pass: ''
}

async function allocateRuntime(): Promise<HubRuntime> {
  const [rtsp, rtmp, api, srt] = await Promise.all([
    freeTcpPort(),
    freeTcpPort(),
    freeTcpPort(),
    freeUdpPort()
  ])
  // Fresh credential every run. Hex only, so it needs no escaping in any URL form.
  return { ports: { rtsp, rtmp, srt, api }, user: 'engine', pass: randomBytes(16).toString('hex') }
}
