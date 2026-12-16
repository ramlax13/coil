import type { ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { getBlock } from '@coil/blocks'
import { hasErrors, parseDoc } from '@coil/schema'
import type {
  Diagnostic,
  EngineEvent,
  EngineSnapshot,
  EngineStatus,
  HubPathPlan,
  LogLine,
  NodeHealth,
  PipelineDoc,
  PlanDiff,
  CaptureDevices,
  PreviewSink,
  ProbeReply,
  RunPlan,
  SwitchPlan,
  WorkerPlan,
  WorkerSnapshot
} from '@coil/schema'
import { defaultStateDir, resolveBinaries } from './binaries'
import type { BinaryPaths } from './binaries'
import { listCaptureDevices } from './devices'
import { compile, hashOf } from './compiler/compile'
import { describeSwitch, initialSwitch, stepSwitch, SWITCH_MESSAGES, useBackupDestination } from './failover'
import type { SwitchState } from './failover'
import { buildHubSetup, listenerKeyOf } from './hub/config'
import type { HubRuntime, HubSetup } from './hub/config'
import { HubManager } from './hub/manager'
import { freeTcpPort, freeUdpPort } from './hub/ports'
import { ensureSlate, slateFileName } from './hub/slate'
import { activeAlarms, alarmName, describeAlarms, parseAlarmLine } from './monitor/alarms'
import type { AlarmKind } from './monitor/alarms'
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
import { preflight } from './preflight'
import { ffprobeBeside, parseProbe, probeArgs, runProbe } from './probe'
import { diffPlans } from './reconciler/diff'
import type { IdentifiedPlan } from './reconciler/diff'
import { canSwitch, offNodes, RUN_EVERYTHING, softenOff, switchBlocks, withoutOff } from './run'
import type { OffReason, RunState } from './run'
import { ChildRegistry, reapOrphans, systemInspector } from './supervisor/orphans'
import type { ProcessInspector } from './supervisor/orphans'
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
  private emitScheduled = false
  private queue: Promise<unknown> = Promise.resolve()
  private initialized: Promise<number> | null = null
  private pathBytes = new Map<string, { at: number; bytes: number; kbps: number }>()
  private readonly probes = new Set<ChildProcess>()
  /** Where each Backup switch is. Kept across applies, so an unrelated edit does not reset a switch. */
  private readonly switchStates = new Map<string, SwitchState>()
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
    this.binaries = resolveBinaries(opts.binaries)
    this.spawn = opts.spawn ?? spawnProcess
    this.registry = new ChildRegistry(join(this.stateDir, 'children.json'))
    this.logs = new LogBook(
      this.redactor,
      opts.logFiles === false ? {} : { dir: join(this.stateDir, 'logs') },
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
    this.initialized ??= reapOrphans(
      join(this.stateDir, 'children.json'),
      this.opts.inspector ?? systemInspector
    ).then((killed) => {
      if (killed.length > 0)
        this.logs.write('engine', 'engine', `cleaned up ${killed.length} process(es) left by a previous run`)
      return killed.length
    })
    return this.initialized
  }

  /** Dry run: compile a document and report what applying it would change. Starts and stops nothing. */
  plan(rawDoc: unknown, secrets: Secrets = this.secrets): PlanResult {
    const parsed = parseDoc(rawDoc)
    if (!parsed.ok)
      return { plan: { hubPaths: [], workers: [], diagnostics: [] }, diagnostics: parsed.diagnostics }
    // Blocks that are switched off stay off across an edit, so they are no part of what it changes.
    const off = offNodes(parsed.doc, this.run)
    const plan = compile(parsed.doc, { held: new Set(off.keys()) })
    if (hasErrors(plan.diagnostics)) return { plan, diagnostics: plan.diagnostics }
    try {
      const running = withoutOff(plan, off)
      const setup = this.buildSetup(running, secrets, this.runtime ?? PLACEHOLDER_RUNTIME)
      return {
        plan,
        diagnostics: plan.diagnostics,
        diff: diffPlans(this.current, this.identify(running, secrets, setup))
      }
    } catch {
      // A secret is missing, so identities cannot be computed. preflight() reports which.
      return { plan, diagnostics: plan.diagnostics }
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
    const parsed = parseDoc(rawDoc)
    if (!parsed.ok) return parsed.diagnostics
    const off = offNodes(parsed.doc, this.current ? this.run : { outputs, overrides: new Map() })
    const plan = compile(parsed.doc, { held: new Set(off.keys()) })
    if (hasErrors(plan.diagnostics)) return plan.diagnostics
    return [
      ...plan.diagnostics,
      ...softenOff(await preflight(parsed.doc, plan, this.preflightContext(secrets)), off)
    ]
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
    opts: { outputs?: RunState['outputs'] } = {}
  ): Promise<ApplyResult> {
    return this.exclusive(async () => {
      await this.init()
      const parsed = parseDoc(rawDoc)
      if (!parsed.ok) return this.reject(parsed.diagnostics)
      const run: RunState = this.current
        ? switchBlocks(parsed.doc, this.run, {})
        : { outputs: opts.outputs ?? 'run', overrides: new Map() }
      this.names = new Map(parsed.doc.nodes.flatMap((n) => (n.label ? [[n.id, n.label] as const] : [])))
      return this.converge(parsed.doc, secrets, run, true)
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
    change: { on?: readonly string[]; off?: readonly string[]; allOutputs?: boolean },
    secrets: Secrets = this.secrets
  ): Promise<ApplyResult> {
    return this.exclusive(async () => {
      const refuse = (code: string, message: string, nodeId?: string): ApplyResult => ({
        ok: false,
        diagnostics: [{ severity: 'error', code, message, ...(nodeId ? { nodeId } : {}) }]
      })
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
      let result = await this.converge(doc, use, next, false)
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

  /** Tell the engine what blocks are called now, for its messages. Restarts nothing. */
  rename(names: Readonly<Record<string, string>>): void {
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
    record: boolean
  ): Promise<ApplyResult> {
    const refuse = (found: Diagnostic[]): ApplyResult =>
      record ? this.reject(found) : { ok: false, diagnostics: found }
    const off = offNodes(doc, run)
    const plan = compile(doc, { held: new Set(off.keys()) })
    const diagnostics = [...plan.diagnostics]
    if (!hasErrors(diagnostics))
      diagnostics.push(...softenOff(await preflight(doc, plan, this.preflightContext(secrets)), off))
    if (hasErrors(diagnostics)) return refuse(diagnostics)

    const running = withoutOff(plan, off)
    this.runtime ??= await allocateRuntime()
    const setup = this.buildSetup(running, secrets, this.runtime)
    const desired = this.identify(running, secrets, setup)
    const diff = diffPlans(this.current, desired)

    if (record) this.diagnostics = diagnostics
    this.setStatus('applying')
    try {
      await this.reconcile(doc, running, secrets, setup, desired, diff, { full: plan, run, off })
    } catch (err) {
      // Leave whatever is still running to its supervisors and report why the change did not complete.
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
    this.setStatus('running')
    return { ok: true, diagnostics, diff }
  }

  private async reconcile(
    doc: PipelineDoc,
    plan: RunPlan,
    secrets: Secrets,
    setup: HubSetup,
    desired: IdentifiedPlan,
    diff: PlanDiff,
    state: { full: RunPlan; run: RunState; off: ReadonlyMap<string, OffReason> }
  ): Promise<void> {
    // A password inside a URL is percent-encoded there, and ffmpeg echoes URLs: mask that form too.
    const values = Object.values(secrets)
    this.redactor.setSecrets([...values, ...values.map(encodeURIComponent), setup.endpoints.pass])
    await Promise.all(
      plan.hubPaths
        .filter((p) => p.slate)
        .map((p) => ensureSlate(p.slate!, this.slateDir, this.binaries.ffmpeg!))
    )

    // Stop what is going away or changing, reconfigure the hub, then start what is new or changed.
    await this.stopWorkers([...diff.stop, ...diff.restart].map((w) => w.id))
    this.doc = doc
    this.secrets = secrets
    this.setup = setup
    this.current = desired
    this.full = state.full
    this.run = state.run
    this.off = state.off
    this.hub ??= this.createHub()
    await this.hub.apply(setup)
    await this.hub.whenReady(15_000)
    const toStart = new Set([...diff.start, ...diff.restart].map((w) => w.id))
    for (const w of plan.workers) {
      if (!toStart.has(w.id)) continue
      const worker = this.createWorker(w, setup, secrets)
      this.workers.set(w.id, worker)
      worker.start()
    }
    // A preview may be open on a block this change added, removed or moved to another stream.
    this.monitors.refresh()
  }

  /** Stop the pipeline: every worker, then the hub. */
  stop(): Promise<void> {
    return this.exclusive(async () => {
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
      this.pathBytes.clear()
      this.switchStates.clear()
      this.switched.clear()
      this.onBackupDestination.clear()
      this.alarms.clear()
      this.alarmsTold.clear()
      this.setStatus('idle')
      this.monitors.refresh()
    })
  }

  /** Stop everything and release resources. The engine cannot be used afterwards. */
  async shutdown(): Promise<void> {
    for (const probe of this.probes) probe.kill('SIGKILL')
    await this.monitors.close()
    await this.stop()
    process.off('exit', this.killOnExit)
    await this.logs.close()
  }

  /** Restart one worker now, skipping backoff. */
  restartWorker(id: string): boolean {
    const worker = this.workers.get(id)
    if (!worker) return false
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
    const values = Object.values(secrets)
    redactor.setSecrets([...values, ...values.map(encodeURIComponent)])

    const run = runProbe(ffprobeBeside(ffmpeg), probeArgs(input), this.opts.probeTimeoutMs ?? 15_000)
    this.probes.add(run.child)
    try {
      const source = parseProbe(await run.result)
      if (!source.video && source.audio.length === 0) return fail('No picture or sound was found there')
      return { ok: true, source }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return fail(/ENOENT/.test(message) ? 'ffprobe was not found beside ffmpeg' : redactor.redact(message))
    } finally {
      this.probes.delete(run.child)
    }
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
      status: this.status,
      workers,
      nodes: this.nodeHealth(workers),
      ingests: this.setup?.ingests ?? [],
      diagnostics: this.diagnostics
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
    return { binaries: this.binaries, secrets, heldPorts: held }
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
      const name = worker?.kind === 'egress' ? worker.reads : worker?.writes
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
    return { plan, workerHashes, pathHashes, listenerKey: listenerKeyOf(setup) }
  }

  private createHub(): HubManager {
    const binary = this.binaries.mediamtx!
    return new HubManager({
      binary,
      dir: join(this.stateDir, 'hub'),
      spawn: this.spawn,
      ...(this.opts.hubPollIntervalMs !== undefined ? { pollIntervalMs: this.opts.hubPollIntervalMs } : {}),
      ...(this.opts.timings ? { timings: this.opts.timings } : {}),
      onChange: () => this.changed(),
      onLog: (stream, line) => this.logs.write('hub', stream, line),
      onPoll: () => this.onHubPoll(),
      onSpawn: (pid) => this.registry.add({ pid, startedAt: Date.now(), binary }),
      onExit: (pid, exit) => {
        if (pid !== undefined) this.registry.remove(pid)
        if (exit.reason !== 'stopped') {
          this.alert(
            'error',
            'The media hub stopped unexpectedly and is being restarted; all streams will reconnect',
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
            w.nodeIds
          )
        }
        return [...FFMPEG_PREFIX, ...argv]
      },
      restart: w.restart,
      health: 'progress',
      quitInput: 'q',
      gate: () => this.gate(w),
      spawn: this.spawn,
      ...(this.opts.timings ? { timings: this.opts.timings } : {}),
      onChange: () => this.changed(),
      onLog: (stream, line) => {
        this.logs.write(w.id, stream, line)
        if (w.watch && stream === 'stderr') this.noteAlarm(w, line)
      },
      onSpawn: (pid) => this.registry.add({ pid, startedAt: Date.now(), binary: ffmpeg }),
      onExit: (pid, exit) => {
        if (pid !== undefined) this.registry.remove(pid)
        // A watcher that has ended sees nothing; the next one starts with a clean sheet.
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
            w.nodeIds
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
    if (this.hub.pathState(reads)?.online) return null
    const path = this.current?.plan.hubPaths.find((p) => p.name === reads)
    // Asked to go out ahead of the show: the path's fallback is there to be read from the start.
    if (path?.alwaysAvailable && path.preRoll) return null
    if (path?.ingest) return 'the encoder to connect'
    return path?.kind === 'stage' ? 'the encoder block upstream' : 'the source upstream'
  }

  /** Read one line of a Stream alarm's log; raise or clear the fault it speaks of, and say so. */
  private noteAlarm(w: WorkerPlan, line: string): void {
    const change = parseAlarmLine(line)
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
      this.alert('info', `Stream alarm ${this.nameOf(nodeId)}: ${alarmName(kind)} is over`, w.id, w.nodeIds)
    }
    for (const kind of activeAlarms(seen)) {
      if (told.has(kind)) continue
      told.add(kind)
      this.alert('warning', `Stream alarm ${this.nameOf(nodeId)}: ${alarmName(kind)}`, w.id, w.nodeIds)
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
    if (!plan || !this.hub?.ready) return
    for (const sw of switches) {
      // A main source that is connected but black, frozen or silent is no better than one that is gone.
      // Its watcher has already waited out the fault's own time, so the switch does not wait again.
      const fault = this.mainFault(sw)
      const { state, switched } = stepSwitch(
        this.switchStates.get(sw.nodeId) ?? initialSwitch(now),
        fault ? { ...sw, switchAfterSec: 0 } : sw,
        this.hub.pathState(sw.main)?.online === true && !fault,
        this.hub.pathState(sw.backup)?.online === true,
        now
      )
      this.switchStates.set(sw.nodeId, state)
      if (!switched) continue
      const readers = plan.workers.filter((w) => w.switch === sw.nodeId)
      for (const w of readers) {
        this.logs.write(w.id, 'engine', `switch ${sw.nodeId}: now reading ${sw[state.active]}`)
        const worker = this.workers.get(w.id)
        if (worker?.pid !== undefined) this.switched.add(w.id)
        worker?.restartNow()
      }
      this.alert(
        switched === 'main-lost' || switched === 'backup-lost' ? 'warning' : 'info',
        switched === 'main-lost' && fault
          ? `Backup switch ${this.nameOf(sw.nodeId)}: the main source has a fault (${fault}); now using the backup`
          : `Backup switch ${this.nameOf(sw.nodeId)}: ${SWITCH_MESSAGES[switched]}`,
        undefined,
        [sw.nodeId]
      )
      this.changed()
    }
  }

  /** What a switch's watcher currently finds wrong with its main source, in words, if anything. */
  private mainFault(sw: SwitchPlan): string | undefined {
    const seen = sw.watcher ? this.alarms.get(sw.watcher) : undefined
    return seen && seen.size > 0 ? describeAlarms(seen).toLowerCase() : undefined
  }

  private switchHealth(sw: SwitchPlan, now: number): NodeHealth {
    if (!this.hub?.ready) return { nodeId: sw.nodeId, state: 'waiting', detail: 'Waiting for the media hub' }
    const state = this.switchStates.get(sw.nodeId) ?? initialSwitch(now)
    const fault = this.mainFault(sw)
    const mainOnline = this.hub.pathState(sw.main)?.online === true && !fault
    const backupOnline = this.hub.pathState(sw.backup)?.online === true
    const flowing = state.active === 'main' ? mainOnline : backupOnline
    return {
      nodeId: sw.nodeId,
      // Passing a live source on is "running"; on its backup it is doing its job, but is worth a look.
      state: !flowing ? 'waiting' : state.active === 'backup' ? 'degraded' : 'running',
      detail: describeSwitch(
        state,
        fault ? { ...sw, switchAfterSec: 0 } : sw,
        mainOnline,
        backupOnline,
        now,
        fault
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
      })
    )
  }

  private onHubPoll(): void {
    // Switches first: a worker waiting on a source that has just been switched away from should be
    // looking at the new one when it is poked.
    this.evaluateSwitches(Date.now())
    for (const worker of this.workers.values()) worker.poke()
    this.monitors.refresh()
    const now = Date.now()
    // The hub counts what each path receives, which gives the bitrate of every input and encoder,
    // including the ones whose own ffmpeg cannot report it (publishing over RTSP has no size to report).
    for (const p of this.current?.plan.hubPaths ?? []) {
      const bytes = this.hub?.pathState(p.name)?.bytesReceived ?? 0
      const last = this.pathBytes.get(p.name)
      const kbps =
        last && now > last.at && bytes >= last.bytes ? ((bytes - last.bytes) * 8) / (now - last.at) : 0
      this.pathBytes.set(p.name, { at: now, bytes, kbps: Math.round(kbps) })
    }
    // Stats ride along on the snapshot, so this is also the 1 Hz stats tick.
    if (this.status === 'running') this.changed()
  }

  private nodeHealth(workers: WorkerSnapshot[]): Record<string, NodeHealth> {
    const nodes: Record<string, NodeHealth> = {}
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
    const now = Date.now()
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

  private alert(
    severity: 'info' | 'warning' | 'error',
    message: string,
    workerId?: string,
    nodeIds?: string[]
  ): void {
    this.send({
      type: 'alert',
      at: Date.now(),
      severity,
      message,
      ...(workerId ? { workerId } : {}),
      ...(nodeIds ? { nodeIds } : {})
    })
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
