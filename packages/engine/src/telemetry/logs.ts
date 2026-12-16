import { createWriteStream, mkdirSync, renameSync, statSync } from 'node:fs'
import type { WriteStream } from 'node:fs'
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
}

interface Channel {
  ring: LogLine[]
  file?: WriteStream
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
    if (now - ch.windowStart >= 1000) {
      if (ch.suppressed > 0) {
        this.accept(ch, { at: now, workerId, stream: 'engine', line: `… ${ch.suppressed} lines suppressed` })
      }
      ch.windowStart = now
      ch.windowCount = 0
      ch.suppressed = 0
    }
    if (++ch.windowCount > this.maxLinesPerSecond) {
      ch.suppressed++
      return
    }
    this.accept(ch, { at: now, workerId, stream, line: this.redactor.redact(text) })
  }

  tail(workerId: string, count = this.ringSize): LogLine[] {
    return this.channels.get(workerId)?.ring.slice(-count) ?? []
  }

  /** Flush and close all files. */
  async close(): Promise<void> {
    const closing: Promise<void>[] = []
    for (const ch of this.channels.values()) {
      const file = ch.file
      if (file) closing.push(new Promise((resolve) => file.end(resolve)))
      delete ch.file
    }
    await Promise.all(closing)
  }

  private accept(ch: Channel, line: LogLine): void {
    ch.ring.push(line)
    if (ch.ring.length > this.ringSize) ch.ring.shift()
    if (ch.filePath) {
      const text = `${new Date(line.at).toISOString()} [${line.stream}] ${line.line}\n`
      if (ch.bytes + text.length > this.maxFileBytes) this.rotate(ch)
      if (!ch.file) {
        ch.file = createWriteStream(ch.filePath, { flags: 'a' })
        // A log file we cannot write must never take a stream down.
        ch.file.on('error', () => {})
      }
      ch.file.write(text)
      ch.bytes += text.length
    }
    this.onLine?.(line)
  }

  private rotate(ch: Channel): void {
    if (!ch.filePath) return
    ch.file?.end()
    delete ch.file
    try {
      renameSync(ch.filePath, ch.filePath.replace(/\.log$/, '.1.log'))
    } catch {
      // If the old file cannot be moved (locked by a sync client, say) we keep appending to it.
    }
    ch.bytes = 0
  }

  private channel(workerId: string): Channel {
    let ch = this.channels.get(workerId)
    if (ch) return ch
    ch = { ring: [], bytes: 0, windowStart: Date.now(), windowCount: 0, suppressed: 0 }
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
