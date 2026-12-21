import type { ExitInfo, RestartPolicy, WorkerSnapshot, WorkerState, WorkerStats } from '@coil/schema'
import { backoffDelay } from './backoff'
import type { ChildHandle, SpawnFn } from './process'
import { LineSplitter, ProgressParser, reasonLine } from './progress'
import type { ProgressRecord } from './progress'

export interface WorkerTimings {
  /** Kill a process that shows no evidence of working this long after spawn. */
  startTimeoutMs: number
  /** Kill a running process whose output time has not moved for this long. */
  stallTimeoutMs: number
  /** Mark as degraded after running slower than `degradedSpeed` for this long. */
  degradedAfterMs: number
  degradedSpeed: number
  /** After asking a process to quit, wait this long before killing it. */
  stopGraceMs: number
  /** A run at least this long counts as healthy and resets the backoff. */
  healthyResetMs: number
  backoffBaseMs: number
  backoffCapMs: number
  backoffJitter: number
  watchdogIntervalMs: number
  /** Window over which current speed (media time per wall time) is measured. */
  speedWindowMs: number
}

export const DEFAULT_TIMINGS: WorkerTimings = {
  startTimeoutMs: 15_000,
  // Leave headroom for the watchdog tick and scheduling within the 10 s detection target.
  stallTimeoutMs: 9500,
  degradedAfterMs: 30_000,
  degradedSpeed: 0.95,
  stopGraceMs: 5_000,
  healthyResetMs: 60_000,
  backoffBaseMs: 1_000,
  backoffCapMs: 30_000,
  backoffJitter: 0.2,
  watchdogIntervalMs: 250,
  speedWindowMs: 5_000
}

export interface WorkerOptions {
  id: string
  kind: WorkerSnapshot['kind']
  label: string
  nodeIds: string[]
  command: string
  /**
   * The arguments, or a function asked for them at every start (when they can change between
   * starts). It is told how many times in a row the process has failed, 0 for a first or healthy start.
   */
  argv: readonly string[] | ((failures: number) => readonly string[])
  cwd?: string
  restart: RestartPolicy
  /**
   * How "running" is established.
   * `progress`: ffmpeg `-progress` on stdout shows output time moving.
   * `manual`: the owner calls `markHealthy()` (used for the hub, which is probed over its API).
   */
  health: 'progress' | 'manual'
  /** Text written to stdin to ask for a clean exit. Without it, stop() kills immediately. */
  quitInput?: string
  /** Returns why the worker cannot start yet (shown to the user), or null when it can. */
  gate?: () => string | null
  /** Runs right before every spawn, e.g. to write a fresh config file. */
  beforeSpawn?: () => void
  spawn: SpawnFn
  timings?: Partial<WorkerTimings>
  random?: () => number
  onChange?: (snapshot: WorkerSnapshot) => void
  /** A new media timestamp, distinct from a heartbeat with no progress. */
  onAdvance?: (now: number) => void
  /** Scrub a failure before keeping it in a snapshot, including spawn errors. */
  redact?: (line: string) => string
  onLog?: (stream: 'stdout' | 'stderr', line: string) => void
  onSpawn?: (pid: number) => void
  onExit?: (pid: number | undefined, exit: ExitInfo) => void
}

type KillReason = Exclude<ExitInfo['reason'], 'exited' | 'stopped'>

/**
 * Supervises one child process: starts it when its upstream is ready, decides
 * from evidence whether it is actually working, kills it if it stalls, and
 * restarts it with backoff when it dies. One Worker never affects another.
 */
export class Worker {
  readonly id: string
  private readonly t: WorkerTimings
  private state: WorkerState = 'stopped'
  private since = Date.now()
  private child: ChildHandle | null = null
  /** Bumped per spawn so callbacks from a previous process are ignored. */
  private generation = 0
  private restarts = 0
  /** Consecutive failures, for backoff. Reset by a healthy run. */
  private attempt = 0
  private waitingFor: string | undefined
  private nextRetryAt: number | undefined
  private runningSince: number | undefined
  // Only timestamps shown to the operator use civil time. A system clock correction during a
  // show must not kill a healthy encoder, suppress the watchdog or change its backoff.
  private healthySince: number | undefined
  private lastExit: ExitInfo | undefined
  private lastStderr: string | undefined
  private killReason: KillReason | undefined
  private restartImmediately = false

  private startTimer: NodeJS.Timeout | undefined
  private watchdog: NodeJS.Timeout | undefined
  private backoffTimer: NodeJS.Timeout | undefined
  private stopTimer: NodeJS.Timeout | undefined
  private stopWaiters: (() => void)[] = []

  // Progress tracking for the current process.
  private lastOutTimeUs: number | null = null
  private lastChangeAt = 0
  private firstOutTimeUs: number | undefined
  private firstChangeAt: number | undefined
  private samples: { at: number; outTimeUs: number }[] = []
  private slowSince: number | undefined
  private stats: WorkerStats | undefined

  constructor(private readonly opts: WorkerOptions) {
    this.id = opts.id
    this.t = { ...DEFAULT_TIMINGS, ...opts.timings }
  }

  get currentState(): WorkerState {
    return this.state
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  /** Begin supervising. No effect if already started. */
  start(): void {
    if (this.state !== 'stopped' && this.state !== 'failed' && this.state !== 'completed') return
    this.attempt = 0
    this.enterWaiting()
  }

  /** Re-check the gate. Call when upstream state may have changed. */
  poke(): void {
    if (this.state !== 'waiting') return
    const blockedBy = this.opts.gate?.() ?? null
    if (blockedBy !== null) {
      if (blockedBy !== this.waitingFor) {
        this.waitingFor = blockedBy
        this.emit()
      }
      return
    }
    this.waitingFor = undefined
    this.spawnChild()
  }

  /** For `health: 'manual'`: the owner has confirmed the process is serving. */
  markHealthy(): void {
    if (this.state !== 'starting') return
    this.becomeRunning()
  }

  /** Restart now, skipping backoff. Used for a user-requested restart. */
  restartNow(): void {
    if (this.state === 'stopping' || this.state === 'stopped') return
    if (this.child) {
      this.restartImmediately = true
      this.child.kill()
      return
    }
    clearTimeout(this.backoffTimer)
    this.nextRetryAt = undefined
    this.attempt = 0
    this.restarts++
    this.enterWaiting()
  }

  /** Stop supervising and end the process: ask politely, then kill after the grace period. */
  stop(): Promise<void> {
    if (this.state === 'stopped') return Promise.resolve()
    clearTimeout(this.backoffTimer)
    this.nextRetryAt = undefined
    const child = this.child
    if (!child) {
      this.setState('stopped')
      return Promise.resolve()
    }
    // A hard kill can synchronously notify us that the child is gone. Subscribe first.
    const done = new Promise<void>((resolve) => this.stopWaiters.push(resolve))
    if (this.state !== 'stopping') {
      this.clearRunTimers()
      this.setState('stopping')
      if (this.opts.quitInput !== undefined) {
        this.stopTimer = setTimeout(() => child.kill(), this.t.stopGraceMs)
        child.writeStdin(this.opts.quitInput)
      } else {
        child.kill()
      }
    }
    return done
  }

  snapshot(): WorkerSnapshot {
    const s: WorkerSnapshot = {
      id: this.opts.id,
      kind: this.opts.kind,
      label: this.opts.label,
      nodeIds: this.opts.nodeIds,
      state: this.state,
      since: this.since,
      restarts: this.restarts
    }
    if (this.child?.pid !== undefined) s.pid = this.child.pid
    if (this.runningSince !== undefined) s.runningSince = this.runningSince
    if (this.nextRetryAt !== undefined) s.nextRetryAt = this.nextRetryAt
    if (this.state === 'waiting' && this.waitingFor !== undefined) s.waitingFor = this.waitingFor
    if (this.lastExit) s.lastExit = this.lastExit
    if (this.stats)
      s.stats = {
        ...this.stats,
        progressAgeMs: Math.max(0, Math.floor(performance.now() - this.lastChangeAt))
      }
    return s
  }

  // ----- internals -----

  private setState(state: WorkerState): void {
    this.state = state
    this.since = Date.now()
    this.emit()
  }

  private emit(): void {
    this.opts.onChange?.(this.snapshot())
  }

  private enterWaiting(): void {
    this.waitingFor = undefined
    this.setState('waiting')
    this.poke()
  }

  private spawnChild(): void {
    this.lastOutTimeUs = null
    this.lastChangeAt = performance.now()
    this.firstOutTimeUs = undefined
    this.firstChangeAt = undefined
    this.samples = []
    this.slowSince = undefined
    this.stats = undefined
    this.lastStderr = undefined
    this.killReason = undefined
    this.restartImmediately = false
    const generation = ++this.generation
    this.setState('starting')

    let child: ChildHandle
    try {
      this.opts.beforeSpawn?.()
      child = this.opts.spawn(
        this.opts.command,
        typeof this.opts.argv === 'function' ? this.opts.argv(this.attempt) : this.opts.argv,
        this.opts.cwd ? { cwd: this.opts.cwd } : undefined
      )
    } catch (err) {
      this.child = null
      this.onGone(null, null, 'spawn-error', err instanceof Error ? err.message : String(err))
      return
    }
    this.child = child
    if (child.pid !== undefined) this.opts.onSpawn?.(child.pid)

    const current = () => generation === this.generation && this.child === child
    const stderr = new LineSplitter((line) => {
      if (!current()) return
      this.lastStderr = reasonLine(this.lastStderr, this.opts.redact?.(line) ?? line)
      this.opts.onLog?.('stderr', line)
    })
    child.onStderr((chunk) => stderr.push(chunk))
    if (this.opts.health === 'progress') {
      const progress = new ProgressParser((record) => {
        if (current()) this.onProgress(record)
      })
      child.onStdout((chunk) => progress.push(chunk))
    } else {
      const stdout = new LineSplitter((line) => {
        if (current()) this.opts.onLog?.('stdout', line)
      })
      child.onStdout((chunk) => stdout.push(chunk))
    }
    child.onError((err) => {
      if (current()) this.onGone(null, null, 'spawn-error', err.message)
    })
    child.onExit((code, signal) => {
      stderr.flush()
      if (current()) this.onGone(code, signal)
    })

    this.startTimer = setTimeout(() => this.kill('start-timeout'), this.t.startTimeoutMs)
    this.watchdog = setInterval(() => this.checkHealth(), this.t.watchdogIntervalMs)
  }

  private becomeRunning(): void {
    clearTimeout(this.startTimer)
    this.runningSince = Date.now()
    this.healthySince = performance.now()
    this.lastChangeAt = this.healthySince
    this.setState('running')
  }

  private onProgress(record: ProgressRecord): void {
    const now = performance.now()
    // Evidence of life is output time *changing*. Progress blocks keep arriving
    // from a process that is blocked on a dead destination; its out_time does not move.
    if (record.outTimeUs !== null && record.outTimeUs !== this.lastOutTimeUs) {
      const first = this.lastOutTimeUs === null
      this.lastOutTimeUs = record.outTimeUs
      // The very first value is a baseline, not movement, unless media has already been written.
      if (!first || record.outTimeUs > 0) {
        this.lastChangeAt = now
        if (this.firstChangeAt === undefined) {
          this.firstChangeAt = now
          this.firstOutTimeUs = record.outTimeUs
        }
        if (this.state === 'starting') this.becomeRunning()
        this.opts.onAdvance?.(now)
      }
    }
    if (record.outTimeUs !== null) {
      this.samples.push({ at: now, outTimeUs: record.outTimeUs })
      while (this.samples.length > 2 && now - this.samples[0]!.at > this.t.speedWindowMs) this.samples.shift()
    }

    const stats: WorkerStats = { outTimeMs: Math.round((record.outTimeUs ?? this.lastOutTimeUs ?? 0) / 1000) }
    if (record.fps !== undefined) stats.fps = record.fps
    if (record.videoFrames !== undefined) stats.videoFrames = record.videoFrames
    if (record.bitrateKbps !== undefined) stats.bitrateKbps = record.bitrateKbps
    if (record.dropFrames !== undefined) stats.dropFrames = record.dropFrames
    if (record.dupFrames !== undefined) stats.dupFrames = record.dupFrames
    const speed = this.currentSpeed()
    if (speed !== undefined) stats.speed = speed
    if (this.firstChangeAt !== undefined && this.firstOutTimeUs !== undefined && record.outTimeUs !== null) {
      stats.driftMs = Math.round((record.outTimeUs - this.firstOutTimeUs) / 1000 - (now - this.firstChangeAt))
    }
    this.stats = stats

    if (speed !== undefined && speed < this.t.degradedSpeed) {
      this.slowSince ??= now
      if (this.state === 'running' && now - this.slowSince >= this.t.degradedAfterMs)
        this.setState('degraded')
    } else if (speed !== undefined) {
      this.slowSince = undefined
      if (this.state === 'degraded') this.setState('running')
    }
  }

  /** Media seconds produced per wall second over the recent window. ffmpeg's own `speed` is a lifetime average. */
  private currentSpeed(): number | undefined {
    const first = this.samples[0]
    const last = this.samples[this.samples.length - 1]
    if (!first || !last || last.at - first.at < 1000) return undefined
    return Math.round(((last.outTimeUs - first.outTimeUs) / 1000 / (last.at - first.at)) * 100) / 100
  }

  private checkHealth(): void {
    if (this.opts.health !== 'progress') return
    if (this.state !== 'running' && this.state !== 'degraded') return
    if (performance.now() - this.lastChangeAt > this.t.stallTimeoutMs) this.kill('stalled')
  }

  private kill(reason: KillReason): void {
    if (!this.child) return
    this.killReason = reason
    this.child.kill()
  }

  private clearRunTimers(): void {
    clearTimeout(this.startTimer)
    clearInterval(this.watchdog)
    clearTimeout(this.stopTimer)
  }

  /** The process is gone (or never started). Decide what happens next. */
  private onGone(code: number | null, signal: string | null, reason?: KillReason, message?: string): void {
    const pid = this.child?.pid
    this.child = null
    this.clearRunTimers()
    const now = Date.now()
    const stopping = this.state === 'stopping'
    const exit: ExitInfo = {
      at: now,
      code,
      signal,
      reason: stopping ? 'stopped' : (reason ?? this.killReason ?? 'exited')
    }
    const text = message ?? this.lastStderr
    if (text !== undefined) exit.message = this.opts.redact?.(text) ?? text
    this.lastExit = exit
    this.killReason = undefined
    const healthyRun =
      this.healthySince !== undefined && performance.now() - this.healthySince >= this.t.healthyResetMs
    this.healthySince = undefined
    this.runningSince = undefined
    this.stats = undefined
    this.opts.onExit?.(pid, exit)

    if (stopping) {
      this.setState('stopped')
      for (const resolve of this.stopWaiters.splice(0)) resolve()
      return
    }
    if (this.restartImmediately) {
      this.restartImmediately = false
      this.attempt = 0
      this.restarts++
      this.enterWaiting()
      return
    }
    if (this.opts.restart === 'never') {
      this.setState(code === 0 && exit.reason === 'exited' ? 'completed' : 'failed')
      return
    }
    if (healthyRun) this.attempt = 0
    this.attempt++
    if (typeof this.opts.restart === 'object' && this.attempt > this.opts.restart.max) {
      this.setState('failed')
      return
    }
    const delay = backoffDelay(
      this.attempt,
      { baseMs: this.t.backoffBaseMs, capMs: this.t.backoffCapMs, jitter: this.t.backoffJitter },
      this.opts.random
    )
    this.nextRetryAt = now + delay
    this.setState('backoff')
    this.backoffTimer = setTimeout(() => {
      this.nextRetryAt = undefined
      this.restarts++
      this.enterWaiting()
    }, delay)
  }
}
