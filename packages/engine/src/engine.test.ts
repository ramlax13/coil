import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { doc } from './compiler/testing'
import { Engine } from './engine'
import { HubApi, HubApiError } from './hub/api'
import { preflight } from './preflight'
import { fakeSpawner } from './supervisor/testing'

vi.mock('./preflight', () => ({
  preflight: vi.fn(),
  udpBinding: () => undefined,
  probeFfmpeg: vi.fn().mockResolvedValue({ enhancedRtmp: true })
}))

const keyed = (id = 'cam') => ({
  id,
  type: 'input.rtmpListen',
  config: { port: 1935, exposure: 'local', streamKey: { $secret: id } }
})
const output = (id = 'out') => ({
  id,
  type: 'output.rtmp',
  config: { url: 'rtmp://127.0.0.1:1234/live/test' }
})
const single = () => doc([keyed(), output()], ['cam>out'])
const keys = { cam: 'on-air', second: 'new-key' }

describe('committing a live plan', () => {
  let stateDir: string
  let engine: Engine
  let fake: ReturnType<typeof fakeSpawner>
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'coil-engine-'))
    fake = fakeSpawner()
    vi.mocked(preflight).mockResolvedValue([])
    vi.spyOn(HubApi.prototype, 'listPaths').mockResolvedValue([])
    engine = new Engine({
      stateDir,
      spawn: fake.spawn,
      binaries: { ffmpeg: process.execPath, mediamtx: process.execPath },
      hubReadyTimeoutMs: 150,
      hubPollIntervalMs: 20,
      timings: { stopGraceMs: 5 },
      logFiles: false
    })
  })
  afterEach(async () => {
    await engine.shutdown()
    vi.restoreAllMocks()
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 })
  })

  it('fails a silent startup, cleans up and can retry in the same engine', async () => {
    vi.spyOn(HubApi.prototype, 'listPaths').mockRejectedValue(new Error('No response'))
    const failed = await engine.apply(single(), keys)
    expect(failed.ok).toBe(false)
    expect(failed.diagnostics).toContainEqual(expect.objectContaining({ code: 'apply.failed' }))
    expect(fake.children).toHaveLength(1)
    expect(fake.last().killed).toBe(true)
    expect(engine.getSnapshot()).toMatchObject({ status: 'idle', workers: [], ingests: [] })
    expect(engine.getSnapshot().hub).toBeUndefined()
    vi.spyOn(HubApi.prototype, 'listPaths').mockResolvedValue([])
    expect((await engine.apply(single(), keys)).ok).toBe(true)
    expect(engine.getSnapshot().status).toBe('running')
  })

  it('rolls back an accepted path addition when a later setting is refused', async () => {
    const add = vi.spyOn(HubApi.prototype, 'addPath').mockResolvedValue()
    const undo = vi.spyOn(HubApi.prototype, 'deletePath').mockResolvedValue()
    vi.spyOn(HubApi.prototype, 'patchGlobal').mockRejectedValue(new HubApiError('invalid', 400))
    expect((await engine.apply(single(), keys)).ok).toBe(true)
    const pid = engine.getSnapshot().hub?.pid
    const extended = doc([keyed(), output(), keyed('second'), output('out2')], ['cam>out', 'second>out2'])
    expect((await engine.apply(extended, keys)).ok).toBe(false)
    expect(add).toHaveBeenCalledWith('src/second', expect.anything())
    expect(undo).toHaveBeenCalledWith('src/second')
    const previous = engine.getSnapshot()
    expect(previous.hub?.pid).toBe(pid)
    expect(previous.hub?.restarts).toBe(0)
    expect(previous.ingests.map((i) => i.nodeId)).toEqual(['cam'])
    expect(previous.workers.map((w) => w.id)).toEqual(['egress:out'])
    expect(previous.status).toBe('running')
  })

  it('lets an operator stop a destination despite an unrelated missing file', async () => {
    expect((await engine.apply(single(), keys)).ok).toBe(true)
    vi.mocked(preflight).mockResolvedValue([
      { severity: 'error', code: 'preflight.fileMissing', message: 'Missing source' }
    ])
    expect((await engine.apply(single(), keys)).ok).toBe(false)
    expect((await engine.setRunning({ off: ['out'] })).ok).toBe(true)
    expect(engine.getSnapshot().nodes.out?.off).toBe('self')
    expect((await engine.setRunning({ on: ['out'] })).ok).toBe(false)
  })

  it('keeps only recent, masked events across Stop and renderer reconnects', async () => {
    const pipeline = single()
    const assigned = { cam: 'private-marker' }
    expect((await engine.apply(pipeline, assigned)).ok).toBe(true)
    for (let i = 0; i < 75; i++) engine.restartWorker('egress:out')
    await engine.stop()
    const { incidents } = engine.getSnapshot()
    expect(incidents).toHaveLength(64)
    expect(incidents?.at(-1)?.message).toBe('Pipeline stopped.')
    expect(JSON.stringify(incidents)).not.toContain(assigned.cam)
    expect(engine.logTail('events').at(-1)?.line).toContain('Pipeline stopped.')
  })

  it('distinguishes an applied ingest key from a pending rotation and a failed edit', async () => {
    const changed = { cam: 'pending-change' }
    const address = () => engine.activeIngestAddress('cam', () => '127.0.0.1')
    expect((await engine.apply(single(), keys)).ok).toBe(true)
    const result = engine.plan(single(), changed)
    expect(result.diff?.settings).toEqual(['cam'])
    expect(JSON.stringify(result)).not.toContain(changed.cam)
    expect(address()?.streamKey).toContain('pass=on-air')
    const patch = vi
      .spyOn(HubApi.prototype, 'patchGlobal')
      .mockRejectedValueOnce(new HubApiError('invalid', 400))
    expect((await engine.apply(single(), changed)).ok).toBe(false)
    expect(address()?.streamKey).toContain('pass=on-air')
    patch.mockResolvedValue()
    expect((await engine.apply(single(), changed)).ok).toBe(true)
    expect(address()?.streamKey).toContain('pass=pending-change')
    expect(JSON.stringify(engine.getSnapshot())).not.toContain(changed.cam)
  })
})
