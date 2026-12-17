import { mkdirSync, statSync } from 'node:fs'
import { appendFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import type { LogLine } from '@coil/schema'
import type { Redactor } from '../plan/resolve'

export interface LogBookOptions {
  /** Directory for log files. Omit to keep logs in memory only. */
  dir?: string
  ringSize?: number
  /** Rotate a worker's file when it reaches this size. One previous file is kept. */
  maxFileBytes?: number
  /** Lines per second accepted per worker; the rest are counted and summarized. */
  maxLinesPerSecond?: number
  /** Reports transitions only. Streaming and in-memory inspection continue through disk errors. */
  onFileStatus?: (workerId: string, writable: boolean) => void
}

interface Channel {
  ring: LogLine[]
  pending: string[]
  pendingBytes: number
  retryAt?: number
  writing?: Promise<void>
  filePath?: string
  bytes: number
  windowStart: number
  windowCount: number
  suppressed: number
}

/**
 * Per-worker logs: a ring buffer in memory for the UI and a rotating file on
 * disk. Every line is redacted on the way in, so nothing downstream of this
 * class can leak a stream key. A process that floods its stderr is throttled
 * rather than allowed to fill the disk or the event channel.
 */
export class LogBook {
  private readonly channels = new Map<string, Channel>()
  private readonly ringSize: number
  private readonly maxFileBytes: number
  private readonly maxLinesPerSecond: number

  constructor(
    private readonly redactor: Redactor,
    private readonly opts: LogBookOptions = {},
    private readonly onLine?: (line: LogLine) => void
  ) {
    this.ringSize = opts.ringSize ?? 300
    this.maxFileBytes = opts.maxFileBytes ?? 5 * 1024 * 1024
    this.maxLinesPerSecond = opts.maxLinesPerSecond ?? 100
    if (opts.dir) mkdirSync(opts.dir, { recursive: true })
  }

  write(workerId: string, stream: LogLine['stream'], text: string): void {
    const now = Date.now()
    const ch = this.channel(workerId)
    const tick = performance.now()
    if (tick - ch.windowStart >= 1000) {
      if (ch.suppressed > 0) {
        this.accept(ch, { at: now, workerId, stream: 'engine', line: `… ${ch.suppressed} lines suppressed` })
      }
      ch.windowStart = tick
      ch.windowCount = 0
      ch.suppressed = 0
    }
    if (++ch.windowCount > this.maxLinesPerSecond) {
      ch.suppressed++
      return
    }
    this.accept(ch, { at: now, workerId, stream, line: this.redactor.redact(text).slice(0, 16384) })
  }

  tail(workerId: string, count = this.ringSize): LogLine[] {
    return this.channels.get(workerId)?.ring.slice(-count) ?? []
  }

  /** Wait until all writes and rotations queued so far have finished. */
  async close(): Promise<void> {
    await Promise.all([...this.channels.values()].flatMap((ch) => (ch.writing ? [ch.writing] : [])))
  }

  private accept(ch: Channel, line: LogLine): void {
    ch.ring.push(line)
    if (ch.ring.length > this.ringSize) ch.ring.shift()
    if (ch.filePath && (ch.retryAt === undefined || performance.now() >= ch.retryAt)) {
      const text = `${new Date(line.at).toISOString()} [${line.stream}] ${line.line}\n`
      const size = Buffer.byteLength(text)
      // A slow or full disk must never build an unbounded queue in the live process.
      if (ch.pendingBytes + size <= 256 * 1024 && size <= this.maxFileBytes) {
        ch.pending.push(text)
        ch.pendingBytes += size
        ch.writing ??= this.drain(ch, line.workerId, ch.filePath)
      }
    }
    this.onLine?.(line)
  }

  /** Serialize small batches per channel. Close the file before rotating it on Windows. */
  private async drain(ch: Channel, id: string, path: string): Promise<void> {
    try {
      while (ch.pending.length) {
        const next = Buffer.byteLength(ch.pending[0]!)
        if (ch.bytes + next > this.maxFileBytes) {
          await rename(path, path.replace(/\.log$/, '.1.log'))
          ch.bytes = 0
        }
        let size = 0
        let count = 0
        for (const text of ch.pending) {
          const bytes = Buffer.byteLength(text)
          if (ch.bytes + size + bytes > this.maxFileBytes) break
          size += bytes
          count++
        }
        const batch = ch.pending.splice(0, count).join('')
        ch.pendingBytes -= size
        await appendFile(path, batch, { mode: 0o600 })
        ch.bytes += size
        if (ch.retryAt !== undefined) {
          delete ch.retryAt
          this.opts.onFileStatus?.(id, true)
        }
      }
    } catch {
      ch.pending = []
      ch.pendingBytes = 0
      const firstFailure = ch.retryAt === undefined
      ch.retryAt = performance.now() + 10_000
      // Recheck actual size in case the file vanished or a write was only partially accepted.
      try {
        ch.bytes = statSync(path).size
      } catch {
        ch.bytes = 0
      }
      if (firstFailure) this.opts.onFileStatus?.(id, false)
    } finally {
      delete ch.writing
    }
  }

  private channel(workerId: string): Channel {
    let ch = this.channels.get(workerId)
    if (ch) return ch
    ch = {
      ring: [],
      pending: [],
      pendingBytes: 0,
      bytes: 0,
      windowStart: performance.now(),
      windowCount: 0,
      suppressed: 0
    }
    if (this.opts.dir) {
      ch.filePath = join(this.opts.dir, workerId.replace(/[^A-Za-z0-9_-]/g, '_') + '.log')
      try {
        ch.bytes = statSync(ch.filePath).size
      } catch {
        ch.bytes = 0
      }
    }
    this.channels.set(workerId, ch)
    return ch
  }
}
