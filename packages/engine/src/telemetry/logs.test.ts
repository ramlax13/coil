import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogLine } from '@coil/schema'
import { Redactor } from '../plan/resolve'
import { LogBook } from './logs'

describe('LogBook', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  const redactor = new Redactor()
  redactor.setSecrets(['live_abc123'])

  it('redacts every line before it is stored or emitted', () => {
    const emitted: LogLine[] = []
    const book = new LogBook(redactor, {}, (l) => emitted.push(l))
    book.write('egress:twitch', 'stderr', 'Cannot open rtmp://live.example.com/app/live_abc123')
    expect(emitted[0]?.line).toBe('Cannot open rtmp://live.example.com/app/***')
    expect(book.tail('egress:twitch')[0]?.line).toBe('Cannot open rtmp://live.example.com/app/***')
  })

  it('keeps a bounded tail per worker', () => {
    const book = new LogBook(redactor, { ringSize: 3, maxLinesPerSecond: 1000 })
    for (let i = 1; i <= 5; i++) book.write('a', 'stderr', `line ${i}`)
    book.write('b', 'stderr', 'other')
    expect(book.tail('a').map((l) => l.line)).toEqual(['line 3', 'line 4', 'line 5'])
    expect(book.tail('b')).toHaveLength(1)
    expect(book.tail('nobody')).toEqual([])
  })

  it('throttles a process that floods its log and says how much was dropped', () => {
    const book = new LogBook(redactor, { maxLinesPerSecond: 10, ringSize: 100 })
    for (let i = 0; i < 500; i++) book.write('enc', 'stderr', 'Non-monotonic DTS')
    expect(book.tail('enc')).toHaveLength(10)

    vi.advanceTimersByTime(1000)
    book.write('enc', 'stderr', 'back to normal')
    const lines = book.tail('enc').map((l) => l.line)
    expect(lines.slice(-2)).toEqual(['… 490 lines suppressed', 'back to normal'])
  })

  it('rotates whole UTF-8 lines without leaving idle handles or oversized files', async () => {
    vi.useRealTimers()
    const dir = mkdtempSync(join(tmpdir(), 'coil-log-bounds-'))
    try {
      const book = new LogBook(redactor, { dir, maxFileBytes: 180 })
      for (let i = 0; i < 37; i++) book.write('enc', 'stdout', `épisode ${i} éééééééééé`)
      await book.close()
      for (const file of ['enc.log', 'enc.1.log']) {
        expect(statSync(join(dir, file)).size).toBeLessThanOrEqual(180)
        expect(readFileSync(join(dir, file), 'utf8')).not.toContain('�')
      }
      expect(readFileSync(join(dir, 'enc.log'), 'utf8')).toContain('épisode 36')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('continues in memory if writing fails and resumes after the directory returns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coil-log-error-'))
    try {
      const states: boolean[] = []
      const book = new LogBook(redactor, { dir, onFileStatus: (_id, ok) => states.push(ok) })
      rmSync(dir, { recursive: true, force: true })
      book.write('hub', 'stderr', 'before')
      await book.close()
      book.write('hub', 'stderr', 'during')
      expect(states).toEqual([false])
      expect(book.tail('hub').map((l) => l.line)).toEqual(['before', 'during'])
      mkdirSync(dir)
      vi.advanceTimersByTime(10_000)
      book.write('hub', 'stderr', 'after')
      await book.close()
      expect(states).toEqual([false, true])
      expect(readFileSync(join(dir, 'hub.log'), 'utf8')).toContain('after')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes redacted lines to a per-worker file', async () => {
    vi.useRealTimers()
    const dir = mkdtempSync(join(tmpdir(), 'coil-logs-'))
    try {
      const book = new LogBook(redactor, { dir })
      book.write('egress:twitch', 'stderr', 'key is live_abc123')
      await book.close()
      const text = readFileSync(join(dir, 'egress_twitch.log'), 'utf8')
      expect(text).toMatch(/\[stderr\] key is \*\*\*\n$/)
      expect(text).not.toContain('live_abc123')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
