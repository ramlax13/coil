import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ChildRegistry,
  parsePsProcessList,
  parseWindowsProcessList,
  reapOrphans,
  sameBinary
} from './orphans'
import type { ProcessInfo, ProcessInspector } from './orphans'

const FFMPEG = 'C:\\tools\\ffmpeg\\bin\\ffmpeg.exe'
const T0 = Date.parse('2026-11-10T18:00:00Z')

function inspectorWith(alive: Record<number, ProcessInfo>) {
  const killed: number[] = []
  const inspector: ProcessInspector = {
    inspect: (pids) => Promise.resolve(new Map(pids.filter((p) => alive[p]).map((p) => [p, alive[p]!]))),
    kill: (pid) => void killed.push(pid)
  }
  return { inspector, killed }
}

describe('orphan reaping', () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'coil-orphans-'))
    file = join(dir, 'children.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('kills a recorded process that is still alive with the same binary and start time', async () => {
    const registry = new ChildRegistry(file)
    registry.add({ pid: 4242, startedAt: T0, binary: FFMPEG })
    const { inspector, killed } = inspectorWith({
      4242: { startedAt: T0 - 300, binary: FFMPEG.toLowerCase() }
    })
    const reaped = await reapOrphans(file, inspector)
    expect(killed).toEqual([4242])
    expect(reaped.map((r) => r.pid)).toEqual([4242])
  })

  it('never kills a recycled pid: different program', async () => {
    new ChildRegistry(file).add({ pid: 4242, startedAt: T0, binary: FFMPEG })
    const { inspector, killed } = inspectorWith({
      4242: { startedAt: T0, binary: 'C:\\Program Files\\Editor\\editor.exe' }
    })
    await reapOrphans(file, inspector)
    expect(killed).toEqual([])
  })

  it('never kills a recycled pid: same program started at another time', async () => {
    new ChildRegistry(file).add({ pid: 4242, startedAt: T0, binary: FFMPEG })
    const { inspector, killed } = inspectorWith({ 4242: { startedAt: T0 + 3_600_000, binary: FFMPEG } })
    await reapOrphans(file, inspector)
    expect(killed).toEqual([])
  })

  it('ignores recorded processes that are gone', async () => {
    new ChildRegistry(file).add({ pid: 4242, startedAt: T0, binary: FFMPEG })
    const { inspector, killed } = inspectorWith({})
    expect(await reapOrphans(file, inspector)).toEqual([])
    expect(killed).toEqual([])
  })

  it('treats a missing or corrupt pidfile as empty', async () => {
    const { inspector } = inspectorWith({})
    expect(await reapOrphans(join(dir, 'nope.json'), inspector)).toEqual([])
    writeFileSync(file, '{ not json')
    expect(await reapOrphans(file, inspector)).toEqual([])
    writeFileSync(file, JSON.stringify([{ pid: 'x' }, null, 7]))
    expect(ChildRegistry.read(file)).toEqual([])
  })

  it('keeps the pidfile in step with spawns and exits', () => {
    const registry = new ChildRegistry(file)
    registry.add({ pid: 1, startedAt: T0, binary: FFMPEG })
    registry.add({ pid: 2, startedAt: T0, binary: FFMPEG })
    registry.remove(1)
    expect(ChildRegistry.read(file).map((r) => r.pid)).toEqual([2])
    registry.remove(2)
    expect(ChildRegistry.read(file)).toEqual([])
  })

  it('keeps supervising through a failed write and repairs the complete list on recovery', () => {
    const changes: boolean[] = []
    const registry = new ChildRegistry(file, (ok) => changes.push(ok))
    mkdirSync(file + '.tmp')
    registry.add({ pid: 10, startedAt: T0, binary: FFMPEG })
    registry.add({ pid: 11, startedAt: T0, binary: FFMPEG })
    expect(changes).toEqual([false])
    rmSync(file + '.tmp', { recursive: true })
    registry.remove(10)
    expect(changes).toEqual([false, true])
    expect(ChildRegistry.read(file).map((r) => r.pid)).toEqual([11])
  })

  it('discards invalid process ids before consulting the operating system', () => {
    writeFileSync(
      file,
      JSON.stringify([-1, 0, 1.5, 2].map((pid) => ({ pid, startedAt: T0, binary: FFMPEG })))
    )
    expect(ChildRegistry.read(file).map((r) => r.pid)).toEqual([2])
  })
})

describe('sameBinary', () => {
  it('compares full paths without regard to case or slash direction', () => {
    expect(sameBinary('C:\\Tools\\ffmpeg.exe', 'c:/tools/FFMPEG.EXE')).toBe(true)
    expect(sameBinary('C:\\Tools\\ffmpeg.exe', 'C:\\Other\\ffmpeg.exe')).toBe(false)
  })

  it('falls back to the executable name when the OS only reports a name', () => {
    expect(sameBinary('/usr/bin/ffmpeg', 'ffmpeg')).toBe(true)
    expect(sameBinary('/usr/bin/ffmpeg', 'ffprobe')).toBe(false)
    // Linux truncates `comm` to 15 characters.
    expect(sameBinary('/opt/a-very-long-binary-name', 'a-very-long-bin')).toBe(true)
  })
})

describe('process list parsers', () => {
  it('parses the Windows query output', () => {
    const out =
      '4242|2026-11-10T18:00:00.1234567Z|C:\\tools\\ffmpeg.exe\r\n\r\ngarbage\r\n77|2026-11-10T18:00:05.0000000Z|C:\\x|y.exe\r\n'
    const map = parseWindowsProcessList(out)
    expect(map.get(4242)).toEqual({
      startedAt: Date.parse('2026-11-10T18:00:00.123Z'),
      binary: 'C:\\tools\\ffmpeg.exe'
    })
    expect(map.get(77)?.binary).toBe('C:\\x|y.exe')
    expect(map.size).toBe(2)
  })

  it('parses ps output', () => {
    const map = parsePsProcessList(
      '  4242 Tue Nov 10 13:00:00 2026 ffmpeg\n   77 Tue Nov 10 13:00:05 2026 mediamtx\n\n'
    )
    expect(map.get(4242)).toEqual({ startedAt: new Date(2026, 10, 10, 13, 0, 0).getTime(), binary: 'ffmpeg' })
    expect(map.get(77)?.binary).toBe('mediamtx')
  })
})
