import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Engine } from '../src/index'
import { allRunning, explainOnFailure, newEngine, Platform, sleep, tempDir, waitFor, worker } from './harness'

/**
 * Looking before sending, and starting and stopping one block at a time.
 *
 * The pipeline is started with its outputs held: the source and the encoder run, and no destination
 * is sent anything. Outputs are then started and stopped one by one, and after each step the
 * processes that were not asked to change are checked to be the very same processes.
 */
describe('previewing, and starting and stopping single blocks', () => {
  const tmp = tempDir('running')
  let engine: Engine
  let platform: Platform

  const out = (id: string, key: string) => ({
    id,
    type: 'output.rtmp',
    config: { url: platform.server(), streamKey: { $secret: key } }
  })
  const pipeline = (extra: Record<string, unknown>[] = []) => ({
    schemaVersion: 1,
    id: 'it-running',
    nodes: [
      { id: 'bars', type: 'input.testPattern', label: 'Studio camera', config: { size: '426x240' } },
      {
        id: 'enc',
        type: 'process.encode',
        config: { width: 426, height: 240, videoBitrateKbps: 500, preset: 'ultrafast' }
      },
      out('a', 'ka'),
      out('b', 'kb'),
      ...extra
    ],
    edges: [
      { id: 'e1', source: 'bars', target: 'enc' },
      { id: 'e2', source: 'enc', target: 'a' },
      { id: 'e3', source: 'enc', target: 'b' },
      ...extra.map((n, i) => ({ id: `x${i}`, source: 'enc', target: n.id as string }))
    ]
  })
  const pidOf = (id: string) => worker(engine.getSnapshot(), id).pid
  const has = (id: string) => engine.getSnapshot().workers.some((w) => w.id === id)
  const node = (id: string) => engine.getSnapshot().nodes[id]

  beforeAll(async () => {
    platform = await Platform.start(tmp.dir)
    engine = newEngine(tmp.dir + '/state')
  })
  afterAll(async () => {
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('starts with outputs held: the source and encoder run, and nothing is sent anywhere', async () => {
    // One destination is not even filled in, and the key of another has not been entered. Neither
    // may stand in the way of looking at the picture.
    const unfinished = { id: 'c', type: 'output.rtmp', config: {} }
    const strict = await engine.preflight(pipeline([unfinished]), { ka: 'alpha' })
    expect(strict.some((d) => d.severity === 'error')).toBe(true)

    const result = await engine.apply(pipeline([unfinished]), { ka: 'alpha' }, { outputs: 'hold' })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([])
    expect(result.diagnostics.filter((d) => d.nodeId === 'c').map((d) => d.severity)).toEqual(['warning'])

    await explainOnFailure(
      engine,
      waitFor('source and encoder running', () => allRunning(engine, ['source:bars', 'encode:enc']), 60_000)
    )
    await sleep(4000)
    expect(await platform.receiving('alpha')).toBe(false)
    expect(await platform.receiving('beta')).toBe(false)

    const snapshot = engine.getSnapshot()
    expect(snapshot.outputsHeld).toBe(true)
    expect(snapshot.workers.map((w) => w.id).sort()).toEqual(['encode:enc', 'source:bars'])
    expect(node('a')).toMatchObject({ state: 'stopped', off: 'self', detail: 'Not started yet' })
    expect(node('enc')?.off).toBeUndefined()
  })

  it('starts one output: that destination receives, and no other process is touched', async () => {
    const before = { source: pidOf('source:bars'), encoder: pidOf('encode:enc') }
    const result = await engine.setRunning({ on: ['a'] })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.diff?.start.map((w) => w.id)).toEqual(['egress:a'])
    expect(result.diff?.restart).toEqual([])
    expect(result.diff?.stop).toEqual([])

    await explainOnFailure(
      engine,
      waitFor('destination a receiving', () => platform.receiving('alpha'), 60_000)
    )
    expect(pidOf('source:bars')).toBe(before.source)
    expect(pidOf('encode:enc')).toBe(before.encoder)
    expect(has('egress:b')).toBe(false)
    expect(await platform.receiving('beta')).toBe(false)
    expect(node('a')?.off).toBeUndefined()
  })

  it('refuses to start an output that still lacks its key, and starts it once the key is there', async () => {
    const refused = await engine.setRunning({ on: ['b'] })
    expect(refused.ok).toBe(false)
    expect(refused.diagnostics.find((d) => d.severity === 'error')).toMatchObject({ nodeId: 'b' })
    expect(has('egress:b')).toBe(false)
    expect(node('b')?.off).toBe('self')

    const sending = pidOf('egress:a')
    const started = await engine.setRunning({ on: ['b'] }, { ka: 'alpha', kb: 'beta' })
    expect(started.ok, JSON.stringify(started.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor('destination b receiving', () => platform.receiving('beta'), 60_000)
    )
    expect(pidOf('egress:a')).toBe(sending)
  })

  it('stops one output and leaves the other, the encoder and the source running untouched', async () => {
    const before = { source: pidOf('source:bars'), encoder: pidOf('encode:enc'), b: pidOf('egress:b') }
    const result = await engine.setRunning({ off: ['a'] })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.diff?.stop.map((w) => w.id)).toEqual(['egress:a'])
    expect(result.diff?.restart).toEqual([])
    expect(result.diff?.interruptedNodeIds).toEqual(['a'])

    await waitFor('destination a to stop receiving', async () => !(await platform.receiving('alpha')), 30_000)
    expect(await platform.receiving('beta')).toBe(true)
    expect(pidOf('source:bars')).toBe(before.source)
    expect(pidOf('encode:enc')).toBe(before.encoder)
    expect(pidOf('egress:b')).toBe(before.b)
    expect(worker(engine.getSnapshot(), 'egress:b').restarts).toBe(0)
    expect(node('a')).toMatchObject({ state: 'stopped', off: 'self', detail: 'Stopped by you' })
  })

  it('"all outputs" starts those that can start, and leaves an unfinished one off, saying why', async () => {
    const b = pidOf('egress:b')
    const result = await engine.setRunning({ allOutputs: true })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.skipped).toEqual(['c'])
    expect(result.diagnostics.find((d) => d.nodeId === 'c')).toMatchObject({ severity: 'warning' })
    expect(result.diff?.start.map((w) => w.id)).toEqual(['egress:a'])
    await explainOnFailure(
      engine,
      waitFor('destination a receiving again', () => platform.receiving('alpha'), 60_000)
    )
    expect(pidOf('egress:b')).toBe(b)
    expect(node('c')).toMatchObject({ off: 'self', detail: 'Stopped by you' })
    // The hold is over: an output added from now on starts when it is applied.
    expect(engine.getSnapshot().outputsHeld).toBeUndefined()
    expect((await engine.setRunning({ off: ['a'] })).ok).toBe(true)
    await waitFor('destination a to stop receiving', async () => !(await platform.receiving('alpha')), 30_000)
  })

  it('keeps a stopped output stopped across an edit to the running pipeline', async () => {
    // The unfinished destination is deleted, which is an edit like any other.
    const result = await engine.apply(pipeline(), { ka: 'alpha', kb: 'beta' })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.diff?.start).toEqual([])
    expect(has('egress:a')).toBe(false)
    expect(node('a')?.off).toBe('self')
    expect(await platform.receiving('beta')).toBe(true)
  })

  it('stops an encoder: its outputs go off with it instead of sending the fallback', async () => {
    const source = pidOf('source:bars')
    const result = await engine.setRunning({ off: ['enc'] })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.diff?.stop.map((w) => w.id).sort()).toEqual(['egress:b', 'encode:enc'])
    await waitFor('destination b to stop receiving', async () => !(await platform.receiving('beta')), 30_000)
    expect(node('enc')?.off).toBe('self')
    expect(node('b')).toMatchObject({ off: 'upstream', state: 'stopped' })
    expect(pidOf('source:bars')).toBe(source)

    // Started again, what it feeds comes back by itself; the output that was stopped by hand does not.
    expect((await engine.setRunning({ on: ['enc'] })).ok).toBe(true)
    await explainOnFailure(
      engine,
      waitFor('destination b receiving again', () => platform.receiving('beta'), 60_000)
    )
    expect(has('egress:a')).toBe(false)
  })

  it('"all outputs" starts what is left', async () => {
    const b = pidOf('egress:b')
    const result = await engine.setRunning({ allOutputs: true })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.diff?.start.map((w) => w.id)).toEqual(['egress:a'])
    await explainOnFailure(
      engine,
      waitFor('destination a receiving again', () => platform.receiving('alpha'), 60_000)
    )
    expect(pidOf('egress:b')).toBe(b)
    expect(engine.getSnapshot().outputsHeld).toBeUndefined()
    expect(Object.values(engine.getSnapshot().nodes).filter((n) => n.off)).toEqual([])
  })

  it('will not stop an input by itself, and says so using the name the user gave it', async () => {
    const refused = await engine.setRunning({ off: ['bars'] })
    expect(refused.ok).toBe(false)
    expect(refused.diagnostics[0]!.message).toContain('Studio camera')
    expect(worker(engine.getSnapshot(), 'source:bars').state).toBe('running')
  })

  it('forgets every start and stop when the pipeline is stopped: the next Start runs everything', async () => {
    await engine.setRunning({ off: ['a'] })
    await engine.stop()
    expect((await engine.setRunning({ on: ['a'] })).ok).toBe(false)

    const result = await engine.apply(pipeline(), { ka: 'alpha', kb: 'beta' })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor(
        'both destinations receiving',
        async () => (await platform.receiving('alpha')) && (await platform.receiving('beta')),
        60_000
      )
    )
    expect(engine.getSnapshot().outputsHeld).toBeUndefined()
    await engine.stop()
  })

  it('sends only to the edited RTMP address after Preview, Apply and explicit release', async () => {
    const preview = (address: string) => ({
      schemaVersion: 1,
      id: 'preview-destination',
      nodes: [
        { id: 'bars', type: 'input.testPattern', config: { size: '426x240' } },
        { id: 'line', type: 'output.rtmp', config: { url: platform.server() + '/' + address } }
      ],
      edges: [{ id: 'feed', source: 'bars', target: 'line' }]
    })
    expect((await engine.apply(preview('original'), {}, { outputs: 'hold' })).ok).toBe(true)
    await waitFor('preview input', () => allRunning(engine, ['source:bars']), 30_000)
    const original = engine.planId
    const source = pidOf('source:bars')
    const target = preview('updated')
    expect(engine.plan(target).diff?.settings).toEqual(['line'])
    expect((await engine.apply(target, {}, { expectedPlanId: original })).ok).toBe(true)
    expect((await engine.setRunning({ allOutputs: true, expectedPlanId: original })).ok).toBe(false)
    expect(await platform.receiving('original')).toBe(false)
    expect(await platform.receiving('updated')).toBe(false)
    expect((await engine.setRunning({ allOutputs: true, expectedPlanId: engine.planId })).ok).toBe(true)
    await waitFor(
      'updated receiver has media',
      async () => (await platform.bytes('updated')) > 64_000,
      30_000
    )
    expect(await platform.bytes('original')).toBe(0)
    expect(pidOf('source:bars')).toBe(source)
    await engine.stop()
  })
})
