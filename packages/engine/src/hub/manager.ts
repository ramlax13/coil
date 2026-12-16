import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExitInfo, WorkerSnapshot } from '@coil/schema'
import type { SpawnFn } from '../supervisor/process'
import { Worker } from '../supervisor/worker'
import type { WorkerTimings } from '../supervisor/worker'
import { HubApi } from './api'
import type { HubPathState } from './api'
import type { HubSetup } from './config'

export interface HubManagerOptions {
  /** Path to the mediamtx executable. */
  binary: string
  /** Directory for the generated config file. */
  dir: string
  spawn: SpawnFn
  pollIntervalMs?: number
  timings?: Partial<WorkerTimings>
  onChange?: (snapshot: WorkerSnapshot) => void
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void
  /** After every poll of the hub's path list, successful or not. */
  onPoll?: () => void
  onSpawn?: (pid: number) => void
  onExit?: (pid: number | undefined, exit: ExitInfo) => void
}

/** Polls that may fail in a row before a hub that is still alive is considered hung and killed. */
const MAX_FAILED_POLLS = 10

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * Runs the MediaMTX hub as a supervised worker and keeps it configured.
 *
 * The hub is treated like any other worker: if it dies it is restarted with
 * backoff, every ffmpeg worker loses its connection and retries, and the
 * system reconverges with no special casing. Configuration changes go through
 * the control API so that adding or removing one path never disturbs another.
 */
export class HubManager {
  private worker: Worker | null = null
  private api: HubApi | null = null
  /** What we want the hub to be running. */
  private desired: HubSetup | null = null
  /** What the live process has, or null if no process is serving. */
  private applied: HubSetup | null = null
  private paths = new Map<string, HubPathState>()
  private pollTimer: NodeJS.Timeout | undefined
  private polling = false
  private failedPolls = 0
  private readonly configPath: string
  private readonly pollIntervalMs: number
  private readyWaiters: (() => void)[] = []
  /** The setup written for the process currently starting; becomes `applied` once its API answers. */
  private spawnedWith: HubSetup | null = null
  /** Serializes reconfiguration so two changes never interleave their API calls. */
  private applying: Promise<void> = Promise.resolve()

  constructor(private readonly opts: HubManagerOptions) {
    mkdirSync(opts.dir, { recursive: true })
    this.configPath = join(opts.dir, 'mediamtx.json')
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000
  }

  /** The hub process is up and answering its API. */
  get ready(): boolean {
    const state = this.worker?.currentState
    return this.applied !== null && (state === 'running' || state === 'degraded')
  }

  pathState(name: string): HubPathState | undefined {
    return this.paths.get(name)
  }

  snapshot(): WorkerSnapshot | undefined {
    return this.worker?.snapshot()
  }

  /** Make the hub match `setup`: start it if needed, otherwise change only what differs. */
  apply(setup: HubSetup): Promise<void> {
    const run = this.applying.then(() => this.applyNow(setup))
    this.applying = run.catch(() => {})
    return run
  }

  private async applyNow(setup: HubSetup): Promise<void> {
    const previous = this.desired
    this.desired = setup
    if (!this.worker) {
      this.start(setup)
      return
    }
    if (previous && previous.apiPort !== setup.apiPort) {
      // Cannot happen within one engine run (ports are chosen once), but a restart is always correct.
      this.api = new HubApi(setup.apiPort, setup.endpoints.user, setup.endpoints.pass)
      this.worker.restartNow()
      return
    }
    if (!this.ready || !this.applied || !this.api) return // The next spawn picks up `desired` from the file.
    try {
      await this.patchLive(this.applied, setup, this.api)
      this.applied = setup
    } catch (err) {
      this.opts.onLog?.('stderr', `live reconfiguration failed, restarting hub: ${String(err)}`)
      this.worker.restartNow()
    }
  }

  /** Resolves once the hub is serving (immediately if it already is). */
  whenReady(timeoutMs: number): Promise<boolean> {
    if (this.ready) return Promise.resolve(true)
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer)
        this.readyWaiters = this.readyWaiters.filter((w) => w !== onReady)
        resolve(ok)
      }
      const onReady = () => done(true)
      const timer = setTimeout(() => done(false), timeoutMs)
      this.readyWaiters.push(onReady)
    })
  }

  async stop(): Promise<void> {
    clearInterval(this.pollTimer)
    this.pollTimer = undefined
    const worker = this.worker
    this.worker = null
    this.applied = null
    this.desired = null
    this.paths.clear()
    await worker?.stop()
  }

  // ----- internals -----

  private start(setup: HubSetup): void {
    this.api = new HubApi(setup.apiPort, setup.endpoints.user, setup.endpoints.pass)
    this.worker = new Worker({
      id: 'hub',
      kind: 'hub',
      label: 'Media hub',
      nodeIds: [],
      command: this.opts.binary,
      argv: [this.configPath],
      cwd: this.opts.dir,
      restart: 'always',
      health: 'manual',
      spawn: this.opts.spawn,
      // Every (re)start begins from the full desired config, including paths added live since the last start.
      beforeSpawn: () => this.writeConfig(),
      ...(this.opts.timings ? { timings: this.opts.timings } : {}),
      ...(this.opts.onChange ? { onChange: this.opts.onChange } : {}),
      ...(this.opts.onLog ? { onLog: this.opts.onLog } : {}),
      ...(this.opts.onSpawn ? { onSpawn: this.opts.onSpawn } : {}),
      onExit: (pid, exit) => {
        this.applied = null
        this.paths.clear()
        this.failedPolls = 0
        this.opts.onExit?.(pid, exit)
      }
    })
    this.worker.start()
    this.pollTimer = setInterval(() => void this.poll(), this.pollIntervalMs)
    void this.poll()
  }

  private writeConfig(): void {
    const setup = this.desired
    if (!setup) return
    // JSON is valid YAML, which is what MediaMTX reads. Contains credentials: owner-only where the OS supports it.
    const tmp = this.configPath + '.tmp'
    writeFileSync(tmp, JSON.stringify({ ...setup.global, paths: setup.paths }, null, 2), { mode: 0o600 })
    renameSync(tmp, this.configPath)
    this.spawnedWith = setup
  }

  private async poll(): Promise<void> {
    const worker = this.worker
    const api = this.api
    if (!worker || !api || this.polling) return
    const state = worker.currentState
    if (state !== 'starting' && state !== 'running' && state !== 'degraded') {
      this.opts.onPoll?.()
      return
    }
    this.polling = true
    try {
      const list = await api.listPaths()
      if (this.worker !== worker) return
      this.failedPolls = 0
      this.paths = new Map(list.map((p) => [p.name, p]))
      if (worker.currentState === 'starting') {
        this.applied = this.spawnedWith
        worker.markHealthy()
        // The desired setup may have moved on while the process was starting.
        if (this.desired && this.applied && this.desired !== this.applied) void this.apply(this.desired)
      }
      if (this.ready) for (const resolve of this.readyWaiters.splice(0)) resolve()
    } catch {
      if (
        this.worker === worker &&
        worker.currentState !== 'starting' &&
        ++this.failedPolls >= MAX_FAILED_POLLS
      ) {
        this.opts.onLog?.('stderr', 'hub stopped answering its API; restarting it')
        this.failedPolls = 0
        worker.restartNow()
      }
    } finally {
      this.polling = false
      this.opts.onPoll?.()
    }
  }

  private async patchLive(from: HubSetup, to: HubSetup, api: HubApi): Promise<void> {
    // Paths first: new ones must exist before workers are started against them.
    for (const [name, conf] of Object.entries(to.paths)) {
      const before = from.paths[name]
      if (before === undefined) await api.addPath(name, conf)
      else if (!same(before, conf)) await api.replacePath(name, conf)
    }
    for (const name of Object.keys(from.paths)) {
      if (!(name in to.paths)) await api.deletePath(name)
    }
    const changed: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(to.global)) {
      if (!same(from.global[key], value)) changed[key] = value
    }
    if (Object.keys(changed).length > 0) await api.patchGlobal(changed)
  }
}
