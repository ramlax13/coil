import type { PreviewSink, PreviewStatus } from '@coil/schema'
import type { ChildHandle, SpawnFn } from '../supervisor/process'
import { LineSplitter } from '../supervisor/progress'
import { MpjpegParser, parseLoudnessLine } from './parse'

/** Where a block's stream can be watched, as the engine sees it right now. */
export interface PreviewTarget {
  /** Hub path that carries the stream. */
  path: string
  /** RTSP address of that path, with the engine's credential. Never logged. */
  url: string
  /** The same address with the credential masked. */
  redactedUrl: string
  /** False while nothing is publishing the path and it has no fallback to show. */
  ready: boolean
  /** What it is waiting for, when not ready. */
  waitingFor?: string
  /** The block whose stream this is, when it is not the block that was asked for. */
  shows?: string
}

export interface MonitorTimings {
  /** Kill and retry a monitor that has produced no picture for this long. */
  stallMs: number
  /** Wait this long before retrying one that exited. */
  retryMs: number
}

export const DEFAULT_MONITOR_TIMINGS: MonitorTimings = { stallMs: 10_000, retryMs: 1_500 }

/** Preview pictures fit inside this box. Enough for a monitor panel, cheap to produce. */
const PREVIEW_WIDTH = 640
const PREVIEW_HEIGHT = 360
const PREVIEW_FPS = 15

/**
 * The ffmpeg command that watches one hub path: small JPEG pictures on stdout,
 * and loudness and peak readings in its log ten times a second.
 *
 * It decodes, so it may read the hub over RTSP (see the rule about outputs).
 * The second output exists only to pull the sound through the meter; its video
 * is a copy into nothing, which costs nothing, and keeps that output valid for
 * a stream with no sound at all.
 */
export function monitorArgv(url: string): string[] {
  return [
    ...['-hide_banner', '-nostats', '-loglevel', 'info'],
    // A monitor should show what is happening now, not what was buffered.
    ...['-fflags', 'nobuffer', '-flags', 'low_delay', '-rtsp_transport', 'tcp', '-i', url],
    ...['-map', '0:v:0', '-vf'],
    `fps=${PREVIEW_FPS},scale=${PREVIEW_WIDTH}:${PREVIEW_HEIGHT}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    ...['-c:v', 'mjpeg', '-q:v', '6', '-f', 'mpjpeg', 'pipe:1'],
    ...['-map', '0:v:0', '-c:v', 'copy', '-map', '0:a:0?', '-af', 'ebur128=peak=true', '-f', 'null', '-']
  ]
}

export interface MonitorManagerOptions {
  /** Path to ffmpeg, if there is one. */
  ffmpeg: () => string | undefined
  spawn: SpawnFn
  /** Where a block's stream can be watched right now, or null if it is not part of what is running. */
  resolve: (nodeId: string) => PreviewTarget | null
  timings?: Partial<MonitorTimings>
  onSpawn?: (pid: number) => void
  onExit?: (pid: number | undefined) => void
  /** A line for the engine's own log. Already free of credentials. */
  log?: (line: string) => void
  /** Masks credentials. ffmpeg repeats the address it was given in its error messages. */
  redact?: (text: string) => string
}

interface Session {
  nodeId: string
  sink: PreviewSink
  /** `key` of the watcher this session is attached to. */
  key?: string
  /** The block whose stream this session is shown, when it is not the one it asked for. */
  shows?: string
  lastStatus?: string
}

/** One running ffmpeg watching one hub path, shared by everyone previewing that path. */
interface Watcher {
  key: string
  target: PreviewTarget
  child: ChildHandle | null
  live: boolean
  stall?: ReturnType<typeof setTimeout>
  retry?: ReturnType<typeof setTimeout>
  /** Last few log lines that were not meter readings: the reason, when it fails. */
  tail: string[]
  failure?: string
  exited?: Promise<void>
}

/**
 * Runs preview monitors on demand. A monitor exists only while someone is
 * watching: opening a preview starts one (or joins the one already watching
 * that stream), and closing the last preview of a stream stops it.
 *
 * Monitors are deliberately outside the plan and the snapshot. They are not
 * part of the pipeline, restarting one affects nothing downstream, and they
 * must never show up as something "Apply" would start or stop.
 */
export class MonitorManager {
  private readonly sessions = new Set<Session>()
  private readonly watchers = new Map<string, Watcher>()
  private readonly timings: MonitorTimings

  constructor(private readonly opts: MonitorManagerOptions) {
    this.timings = { ...DEFAULT_MONITOR_TIMINGS, ...opts.timings }
  }

  /** Start watching a block. Returns the function that stops watching. */
  open(nodeId: string, sink: PreviewSink): () => void {
    const session: Session = { nodeId, sink }
    this.sessions.add(session)
    this.refresh()
    return () => {
      if (!this.sessions.delete(session)) return
      this.refresh()
    }
  }

  /** Pids of the monitors running now, for last-resort cleanup. */
  pids(): number[] {
    return [...this.watchers.values()].flatMap((w) => (w.child?.pid !== undefined ? [w.child.pid] : []))
  }

  /**
   * Bring the running monitors in line with who is watching what. Call it
   * whenever that may have changed: a preview opened or closed, the pipeline
   * was applied or stopped, or the hub reported new path states.
   */
  refresh(): void {
    const wanted = new Map<string, PreviewTarget>()
    for (const session of this.sessions) {
      const target = this.opts.resolve(session.nodeId)
      delete session.key
      delete session.shows
      if (!target) {
        this.tell(session, { state: 'idle', detail: 'Start the pipeline to see this block' })
        continue
      }
      const shows = target.shows ? { shows: target.shows } : {}
      if (!this.opts.ffmpeg()) {
        this.tell(session, { state: 'idle', detail: 'ffmpeg was not found, so there is no preview' })
        continue
      }
      if (!target.ready) {
        this.tell(session, {
          state: 'waiting',
          detail: `Waiting for ${target.waitingFor ?? 'the stream'}`,
          ...shows
        })
        continue
      }
      // The address is part of the identity: after a hub restart on new ports, the old monitor is no use.
      const key = `${target.path}\n${target.url}`
      session.key = key
      if (target.shows) session.shows = target.shows
      wanted.set(key, target)
    }

    for (const [key, watcher] of this.watchers) {
      if (!wanted.has(key)) this.stopWatcher(watcher)
    }
    for (const [key, target] of wanted) {
      const watcher = this.watchers.get(key) ?? this.startWatcher(key, target)
      for (const session of this.sessions) {
        if (session.key !== key) continue
        // Per viewer, not per stream: the encoder's own viewer and a filter's viewer share a monitor.
        const shows = session.shows ? { shows: session.shows } : {}
        this.tell(
          session,
          watcher.live
            ? { state: 'live', ...shows }
            : { state: 'starting', ...(watcher.failure ? { detail: watcher.failure } : {}), ...shows }
        )
      }
    }
  }

  /** Stop every monitor and forget every viewer. Resolves when the processes are gone. */
  async close(): Promise<void> {
    this.sessions.clear()
    await this.settle()
  }

  /** Stop what is no longer wanted and wait for those processes to exit. */
  async settle(): Promise<void> {
    const before = [...this.watchers.values()]
    this.refresh()
    await Promise.all(
      before.filter((w) => !this.watchers.has(w.key)).map((w) => w.exited ?? Promise.resolve())
    )
  }

  private tell(session: Session, status: PreviewStatus): void {
    const text = JSON.stringify(status)
    if (session.lastStatus === text) return
    session.lastStatus = text
    deliver(() => session.sink.status(status))
  }

  private viewers(key: string): Session[] {
    return [...this.sessions].filter((s) => s.key === key)
  }

  private startWatcher(key: string, target: PreviewTarget): Watcher {
    const watcher: Watcher = { key, target, child: null, live: false, tail: [] }
    this.watchers.set(key, watcher)
    this.spawnWatcher(watcher)
    return watcher
  }

  private spawnWatcher(watcher: Watcher): void {
    const ffmpeg = this.opts.ffmpeg()
    if (!ffmpeg) return
    this.opts.log?.(`ffmpeg ${monitorArgv(watcher.target.redactedUrl).join(' ')}`)
    const child = this.opts.spawn(ffmpeg, monitorArgv(watcher.target.url))
    watcher.child = child
    watcher.live = false
    watcher.tail = []
    let resolveExited: () => void = () => {}
    watcher.exited = new Promise((resolve) => (resolveExited = resolve))
    if (child.pid !== undefined) this.opts.onSpawn?.(child.pid)

    const armStall = () => {
      clearTimeout(watcher.stall)
      // No picture for this long means it is stuck, whatever the process says: kill it and start over.
      watcher.stall = setTimeout(() => child.kill(), this.timings.stallMs)
    }
    armStall()

    const frames = new MpjpegParser((jpeg) => {
      armStall()
      if (!watcher.live) {
        watcher.live = true
        delete watcher.failure
        this.refresh()
      }
      for (const session of this.viewers(watcher.key)) deliver(() => session.sink.frame(jpeg))
    })
    child.onStdout((chunk) => {
      try {
        frames.push(chunk)
      } catch {
        child.kill()
      }
    })
    const lines = new LineSplitter((line) => {
      const levels = parseLoudnessLine(line)
      if (levels) {
        for (const session of this.viewers(watcher.key)) deliver(() => session.sink.levels(levels))
      } else {
        watcher.tail = [...watcher.tail, line].slice(-5)
      }
    })
    child.onStderr((chunk) => lines.push(chunk))

    const ended = (reason?: string) => {
      if (watcher.child !== child) return
      clearTimeout(watcher.stall)
      watcher.child = null
      watcher.live = false
      this.opts.onExit?.(child.pid)
      resolveExited()
      if (this.watchers.get(watcher.key) !== watcher) return
      // Still wanted: say why it stopped and try again shortly. A source that has gone away is the
      // usual cause, and the next refresh will turn this into "waiting" once the hub reports it.
      const why = reason ?? lastError(watcher.tail)
      if (why === undefined) delete watcher.failure
      else watcher.failure = this.opts.redact ? this.opts.redact(why) : why
      if (watcher.failure) this.opts.log?.(`monitor of ${watcher.target.path} ended: ${watcher.failure}`)
      watcher.retry = setTimeout(() => {
        if (this.watchers.get(watcher.key) === watcher && !watcher.child) this.spawnWatcher(watcher)
        this.refresh()
      }, this.timings.retryMs)
      this.refresh()
    }
    child.onExit(() => {
      lines.flush()
      ended()
    })
    child.onError((err) => ended(err.message))
  }

  private stopWatcher(watcher: Watcher): void {
    this.watchers.delete(watcher.key)
    clearTimeout(watcher.stall)
    clearTimeout(watcher.retry)
    const child = watcher.child
    if (!child) return
    // It only reads, so there is nothing to finish writing: end it at once. Its exit handler does the
    // bookkeeping, and sees that the watcher is no longer wanted.
    child.kill()
  }
}

/** A viewer that throws (a closed connection, say) must not take the monitor or the other viewers with it. */
function deliver(fn: () => void): void {
  try {
    fn()
  } catch {
    // Nothing useful to do: the transport will close the session when it notices.
  }
}

/** The line most likely to explain an exit: the last one that is not routine chatter. */
function lastError(tail: string[]): string | undefined {
  const line = [...tail].reverse().find((l) => !/^\s*(frame=|\[out#|video:|Exiting|Conversion)/.test(l))
  return line?.replace(/^\[[^\]]*\]\s*/, '').trim()
}
