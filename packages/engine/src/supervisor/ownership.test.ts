import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine } from '../engine'

describe('exclusive ownership of the child registry', () => {
  let dir: string
  const engines: Engine[] = []
  const inspect = vi.fn(() => Promise.resolve(new Map()))
  const engine = (stateDir: string) => {
    const e = new Engine({ stateDir, logFiles: false, inspector: { inspect, kill: vi.fn() } })
    engines.push(e)
    return e
  }
  beforeEach(() => {
    inspect.mockClear()
    dir = mkdtempSync(join(tmpdir(), 'coil-owner-'))
    writeFileSync(join(dir, 'children.json'), JSON.stringify([{ pid: 42, startedAt: 1, binary: 'ffmpeg' }]))
  })
  afterEach(async () => {
    await Promise.all(engines.splice(0).map((e) => e.shutdown()))
    rmSync(dir, { recursive: true, force: true })
  })
  it('never inspects or reaps another live engine’s children, even through an alias', async () => {
    const owner = engine(dir)
    const other = engine(dir + '/.')
    await Promise.all([owner.init(), owner.init()])
    expect(inspect).toHaveBeenCalledOnce()
    await expect(other.init()).rejects.toThrow(/another Coil engine/i)
    expect(await other.apply({})).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'engine.stateUnavailable' }]
    })
    expect(inspect).toHaveBeenCalledOnce()
    await owner.shutdown()
    await other.init()
    expect(inspect).toHaveBeenCalledTimes(2)
    await expect(owner.init()).rejects.toThrow(/shut down/)
  })
  it('admits exactly one starter in a race and allows a separate state directory', async () => {
    const starts = await Promise.allSettled([engine(dir).init(), engine(dir).init()])
    expect(starts.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected'])
    await engine(join(dir, 'other')).init()
    expect(inspect).toHaveBeenCalledOnce()
  })
})
