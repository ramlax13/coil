import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'

/** A child the engine started, as recorded on disk so a later launch can clean up after a crash. */
export interface ChildRecord {
  pid: number
  /** Epoch ms, taken right after spawn. */
  startedAt: number
  /** Absolute path of the executable. */
  binary: string
}

/** What the OS says about a live process. */
export interface ProcessInfo {
  startedAt: number
  /** Full path where the OS provides it, otherwise the executable name. */
  binary: string
}

export interface ProcessInspector {
  /** Info for each of `pids` that is still alive. */
  inspect(pids: number[]): Promise<Map<number, ProcessInfo>>
  kill(pid: number): void
}

/**
 * The pidfile. Rewritten atomically on every spawn and exit, so it always
 * lists exactly the children that are (or were, if we crashed) alive.
 */
export class ChildRegistry {
  private readonly records = new Map<number, ChildRecord>()
  private writable = true

  constructor(
    private readonly file: string,
    private readonly onWritable?: (ok: boolean) => void
  ) {
    mkdirSync(dirname(file), { recursive: true })
  }

  add(record: ChildRecord): void {
    this.records.set(record.pid, record)
    this.write()
  }

  remove(pid: number): void {
    if (this.records.delete(pid)) this.write()
  }

  private write(): void {
    const tmp = this.file + '.tmp'
    // A full disk or a transient file lock must never interrupt child supervision. Keep the
    // authoritative in-memory list, retry it as a whole on the next change, and report transitions.
    let ok = true
    try {
      writeFileSync(tmp, JSON.stringify([...this.records.values()]), { mode: 0o600 })
      renameSync(tmp, this.file)
    } catch {
      ok = false
    }
    if (ok !== this.writable) {
      this.writable = ok
      this.onWritable?.(ok)
    }
  }

  static read(file: string): ChildRecord[] {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return []
    }
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (r): r is ChildRecord =>
        typeof r === 'object' &&
        r !== null &&
        Number.isSafeInteger((r as ChildRecord).pid) &&
        (r as ChildRecord).pid > 0 &&
        Number.isFinite((r as ChildRecord).startedAt) &&
        typeof (r as ChildRecord).binary === 'string'
    )
  }
}

/** Same executable? Compares full paths when both sides have one, names otherwise (Linux `ps` truncates to 15 chars). */
export function sameBinary(recorded: string, actual: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()
  const a = norm(recorded)
  const b = norm(actual)
  if (b.includes('/')) return a === b
  const name = basename(a)
  return name === b || (b.length >= 15 && name.startsWith(b))
}

/**
 * Kill processes left behind by a previous engine that died without cleaning
 * up. A recorded pid is only killed if a live process with that pid also has
 * the recorded executable and start time, so a recycled pid is never touched.
 */
export async function reapOrphans(
  file: string,
  inspector: ProcessInspector,
  toleranceMs = 10_000
): Promise<ChildRecord[]> {
  const records = ChildRegistry.read(file)
  if (records.length === 0) return []
  const alive = await inspector.inspect(records.map((r) => r.pid))
  const killed: ChildRecord[] = []
  for (const record of records) {
    const info = alive.get(record.pid)
    if (!info) continue
    if (!sameBinary(record.binary, info.binary)) continue
    if (Math.abs(info.startedAt - record.startedAt) > toleranceMs) continue
    try {
      inspector.kill(record.pid)
      killed.push(record)
    } catch {
      // Already gone, or not ours to kill. Either way there is nothing more to do.
    }
  }
  return killed
}

const run = (cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 15_000 }, (_err, stdout) => resolve(stdout ?? ''))
  })

/** Parses `pid|ISO start time|executable path` lines (our PowerShell query's output). */
export function parseWindowsProcessList(out: string): Map<number, ProcessInfo> {
  const result = new Map<number, ProcessInfo>()
  for (const line of out.split(/\r?\n/)) {
    const [pid, started, ...rest] = line.trim().split('|')
    const startedAt = Date.parse(started ?? '')
    if (!pid || Number.isNaN(startedAt)) continue
    result.set(Number(pid), { startedAt, binary: rest.join('|') })
  }
  return result
}

/** Parses `ps -o pid=,lstart=,comm=` lines: `  123 Mon Nov 10 13:03:00 2026 ffmpeg`. */
export function parsePsProcessList(out: string): Map<number, ProcessInfo> {
  const result = new Map<number, ProcessInfo>()
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.+?)\s*$/.exec(line)
    if (!m) continue
    const startedAt = Date.parse(m[2]!)
    if (Number.isNaN(startedAt)) continue
    result.set(Number(m[1]), { startedAt, binary: m[3]! })
  }
  return result
}

export const systemInspector: ProcessInspector = {
  async inspect(pids) {
    if (pids.length === 0) return new Map()
    if (process.platform === 'win32') {
      const filter = pids.map((p) => `ProcessId=${Math.trunc(p)}`).join(' OR ')
      const script =
        `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { ` +
        `'{0}|{1}|{2}' -f $_.ProcessId, $_.CreationDate.ToUniversalTime().ToString('o'), $_.ExecutablePath }`
      return parseWindowsProcessList(
        await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
      )
    }
    return parsePsProcessList(
      await run('ps', [
        '-o',
        'pid=',
        '-o',
        'lstart=',
        '-o',
        'comm=',
        '-p',
        pids.map((p) => Math.trunc(p)).join(',')
      ])
    )
  },
  kill(pid) {
    process.kill(pid, 'SIGKILL')
  }
}
