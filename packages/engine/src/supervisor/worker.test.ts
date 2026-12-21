import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerSnapshot } from '@coil/schema'
import { fakeSpawner } from './testing'
import { Worker } from './worker'
import type { WorkerOptions } from './worker'

const SECOND = 1_000_000 // microseconds of media time

function setup(overrides: Partial<WorkerOptions> = {}) {
  const spawner = fakeSpawner()
  const states: string[] = []
  const exits: { pid: number | undefined; reason: string }[] = []
  const worker = new Worker({
    id: 'egress:out',
    kind: 'egress',
    label: 'Test output',
    nodeIds: ['out'],
    command: 'ffmpeg',
    argv: ['-i', 'in', 'out'],
    restart: 'always',
    health: 'progress',
    quitInput: 'q',
    spawn: spawner.spawn,
    random: () => 0.5, // no jitter: delays are exactly 1s, 2s, 4s…
    onChange: (s: WorkerSnapshot) => {
      if (states[states.length - 1] !== s.state) states.push(s.state)
    },
    onExit: (pid, exit) => exits.push({ pid, reason: exit.reason }),
    ...overrides
  })
  /** Feed progress every 500 ms of fake time, advancing media time at `speed`. */
  const play = (ms: number, speed = 1) => {
    const child = spawner.last()
    let media = worker.snapshot().stats?.outTimeMs ?? 0
    for (let t = 0; t < ms; t += 500) {
      vi.advanceTimersByTime(500)
      media += 500 * speed
      child.progress(Math.round(media * 1000))
    }
  }
  return { worker, spawner, states, exits, play }
}

describe('Worker', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('never keeps raw process errors in an exit, even after the credential changes', () => {
    let key = 'test-only'
    const { worker, spawner } = setup({ redact: (line) => line.replaceAll(key, '***') })
    worker.start()
    spawner.last().stderr('Could not write to /test-only\n')
    key = 'next'
    spawner.last().exit(1)
    expect(worker.snapshot().lastExit?.message).toBe('Could not write to /***')
    worker.restartNow()
    spawner.last().fail(new Error('spawn next'))
    expect(worker.snapshot().lastExit?.message).toBe('spawn ***')
  })

  it('settles a stop even if the ungraceful child exits synchronously', async () => {
    const spawner = fakeSpawner()
    const hub = new Worker({
      id: 'hub',
      kind: 'hub',
      label: 'Hub',
      nodeIds: [],
      command: 'hub',
      argv: [],
      health: 'manual',
      restart: 'always',
      spawn: spawner.spawn
    })
    hub.start()
    await hub.stop()
    expect(hub.snapshot().state).toBe('stopped')
  })

  it('does not call a process running until its output time actually moves', () => {
    const { worker, spawner } = setup()
    worker.start()
    expect(worker.currentState).toBe('starting')

    const child = spawner.last()
    child.progress('N/A')
    child.progress(0)
    child.progress(0)
    expect(worker.currentState).toBe('starting')

    child.progress(0.5 * SECOND)
    expect(worker.currentState).toBe('running')
    expect(worker.snapshot().pid).toBe(child.pid)
  })

  it('waits for its gate and starts when poked after the gate opens', () => {
    let upstreamOnline = false
    const { worker, spawner } = setup({ gate: () => (upstreamOnline ? null : 'the encoder upstream') })
    worker.start()
    expect(worker.snapshot()).toMatchObject({ state: 'waiting', waitingFor: 'the encoder upstream' })
    expect(spawner.children).toHaveLength(0)

    worker.poke()
    expect(spawner.children).toHaveLength(0)

    upstreamOnline = true
    worker.poke()
    expect(worker.currentState).toBe('starting')
    expect(spawner.children).toHaveLength(1)
  })

  it('kills a process that never produces output and retries after backoff', () => {
    const { worker, spawner, exits } = setup()
    worker.start()
    const first = spawner.last()
    first.progress(0)

    vi.advanceTimersByTime(14_999)
    expect(first.killed).toBe(false)
    vi.advanceTimersByTime(1)
    expect(first.killed).toBe(true)
    expect(exits).toEqual([{ pid: first.pid, reason: 'start-timeout' }])
    expect(worker.snapshot()).toMatchObject({ state: 'backoff', nextRetryAt: Date.now() + 1000 })

    vi.advanceTimersByTime(1000)
    expect(spawner.children).toHaveLength(2)
    expect(worker.snapshot()).toMatchObject({ state: 'starting', restarts: 1 })
  })

  it('ignores system clock changes for drift, speed and the stall watchdog', () => {
    const { worker, play, spawner } = setup()
    worker.start()
    play(4000)
    const date = Date.now()
    vi.setSystemTime(date + 60_000)
    play(1000)
    expect(worker.snapshot().stats).toMatchObject({ driftMs: 0, speed: 1 })
    expect(spawner.last().killed).toBe(false)
    vi.setSystemTime(date - 60_000)
    const child = spawner.last()
    vi.advanceTimersByTime(10000)
    expect(child.killed).toBe(true)
    expect(worker.snapshot().lastExit?.reason).toBe('stalled')
  })

  it('detects a stall from frozen output time even while progress events keep arriving', () => {
    // Seen in the M0 spike: an egress blocked on a dead destination keeps reporting progress
    // every 0.5 s, with out_time frozen. Counting events would never notice.
    const { worker, spawner, play, exits } = setup()
    worker.start()
    play(3000)
    expect(worker.currentState).toBe('running')

    const child = spawner.last()
    const frozenAt = 3 * SECOND
    for (let t = 0; t < 9500; t += 500) {
      vi.advanceTimersByTime(500)
      child.progress(frozenAt)
    }
    expect(child.killed).toBe(false)

    vi.advanceTimersByTime(500)
    child.progress(frozenAt)
    expect(child.killed).toBe(true)
    expect(exits[0]?.reason).toBe('stalled')
    expect(worker.currentState).toBe('backoff')
  })

  it('backs off exponentially and resets after a healthy run', () => {
    const { worker, spawner, play } = setup()
    worker.start()
    const delays: number[] = []
    for (let i = 0; i < 4; i++) {
      spawner.last().exit(1)
      const s = worker.snapshot()
      delays.push(s.nextRetryAt! - Date.now())
      vi.advanceTimersByTime(delays[i]!)
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000])

    // A run of a minute or more counts as recovered: the next failure starts from 1 s again.
    play(61_000)
    expect(worker.currentState).toBe('running')
    spawner.last().exit(1)
    expect(worker.snapshot().nextRetryAt! - Date.now()).toBe(1000)
  })

  it('caps the backoff delay', () => {
    const { worker, spawner } = setup()
    worker.start()
    let delay = 0
    for (let i = 0; i < 10; i++) {
      spawner.last().exit(1)
      delay = worker.snapshot().nextRetryAt! - Date.now()
      vi.advanceTimersByTime(delay)
    }
    expect(delay).toBe(30_000)
  })

  it('records the last stderr line as the reason for an exit', () => {
    const { worker, spawner } = setup()
    worker.start()
    spawner.last().stderr('Connection to tcp://example.invalid:1935 failed: Connection refused\n')
    spawner.last().exit(1)
    expect(worker.snapshot().lastExit).toMatchObject({
      reason: 'exited',
      code: 1,
      message: 'Connection to tcp://example.invalid:1935 failed: Connection refused'
    })
  })

  it('with restart "never", ends as completed on a clean exit and failed otherwise', () => {
    const clean = setup({ restart: 'never' })
    clean.worker.start()
    clean.spawner.last().exit(0)
    expect(clean.worker.currentState).toBe('completed')

    const crashed = setup({ restart: 'never' })
    crashed.worker.start()
    crashed.spawner.last().exit(1)
    expect(crashed.worker.currentState).toBe('failed')
    vi.advanceTimersByTime(120_000)
    expect(crashed.spawner.children).toHaveLength(1)
  })

  it('gives up once a finite restart budget is spent', () => {
    const { worker, spawner } = setup({ restart: { max: 2 } })
    worker.start()
    for (let i = 0; i < 2; i++) {
      spawner.last().exit(1)
      expect(worker.currentState).toBe('backoff')
      vi.advanceTimersByTime(worker.snapshot().nextRetryAt! - Date.now())
    }
    spawner.last().exit(1)
    expect(worker.currentState).toBe('failed')
    expect(spawner.children).toHaveLength(3)
  })

  it('treats a failure to spawn like any other failure', () => {
    const { worker, spawner, exits } = setup()
    worker.start()
    spawner.last().fail(new Error('spawn ffmpeg ENOENT'))
    expect(exits[0]?.reason).toBe('spawn-error')
    expect(worker.snapshot()).toMatchObject({
      state: 'backoff',
      lastExit: { message: 'spawn ffmpeg ENOENT' }
    })
  })

  it('stops by asking first and killing only after the grace period', async () => {
    const { worker, spawner, play } = setup()
    worker.start()
    play(2000)
    const child = spawner.last()

    let stopped = false
    const stopping = worker.stop().then(() => (stopped = true))
    expect(child.stdin).toEqual(['q'])
    expect(worker.currentState).toBe('stopping')
    expect(child.killed).toBe(false)

    vi.advanceTimersByTime(4999)
    expect(child.killed).toBe(false)
    vi.advanceTimersByTime(1)
    expect(child.killed).toBe(true)

    await stopping
    expect(stopped).toBe(true)
    expect(worker.snapshot()).toMatchObject({ state: 'stopped', lastExit: { reason: 'stopped' } })
    vi.advanceTimersByTime(120_000)
    expect(spawner.children).toHaveLength(1)
  })

  it('does not kill a process that exits on its own when asked', async () => {
    const { worker, spawner, play } = setup()
    worker.start()
    play(2000)
    const child = spawner.last()
    const stopping = worker.stop()
    child.exit(0)
    await stopping
    expect(child.killed).toBe(false)
    expect(worker.currentState).toBe('stopped')
  })

  it('cancels a pending retry when stopped during backoff', async () => {
    const { worker, spawner } = setup()
    worker.start()
    spawner.last().exit(1)
    expect(worker.currentState).toBe('backoff')
    await worker.stop()
    vi.advanceTimersByTime(120_000)
    expect(worker.currentState).toBe('stopped')
    expect(spawner.children).toHaveLength(1)
  })

  it('marks a worker degraded when it runs slow for a sustained period, and recovers', () => {
    const { worker, play } = setup()
    worker.start()
    play(5000)
    expect(worker.currentState).toBe('running')

    play(20_000, 0.8)
    expect(worker.currentState).toBe('running') // slow, but not for long enough yet
    play(15_000, 0.8)
    expect(worker.currentState).toBe('degraded')
    expect(worker.snapshot().stats?.speed).toBeCloseTo(0.8, 1)

    play(10_000, 1)
    expect(worker.currentState).toBe('running')
  })

  it('reports drift between media time and wall time', () => {
    const { worker, play } = setup()
    worker.start()
    play(10_000, 1.1)
    // 10% fast over ~10 s of wall time, measured from the first advance.
    expect(worker.snapshot().stats?.driftMs).toBeGreaterThan(800)
    expect(worker.snapshot().stats?.driftMs).toBeLessThan(1100)
  })

  it('restarts immediately on request, without backoff', () => {
    const { worker, spawner, play } = setup()
    worker.start()
    play(2000)
    worker.restartNow()
    expect(spawner.children).toHaveLength(2)
    expect(worker.snapshot()).toMatchObject({ state: 'starting', restarts: 1 })
  })

  it('ignores output from a process it has already replaced', () => {
    const { worker, spawner } = setup()
    worker.start()
    const first = spawner.last()
    first.diesWhenKilled = false
    worker.restartNow() // kill requested, but the old process lingers
    first.exit(null, 'SIGKILL')
    const second = spawner.last()
    expect(second).not.toBe(first)

    first.progress(5 * SECOND)
    expect(worker.currentState).toBe('starting')
    second.progress(1 * SECOND)
    expect(worker.currentState).toBe('running')
  })

  it('supports externally confirmed health for processes without progress output', () => {
    const { worker, spawner } = setup({ health: 'manual', quitInput: undefined })
    worker.start()
    expect(worker.currentState).toBe('starting')
    worker.markHealthy()
    expect(worker.currentState).toBe('running')
    // No progress output means no stall watchdog: it must not be killed for being quiet.
    vi.advanceTimersByTime(60_000)
    expect(spawner.last().killed).toBe(false)
  })
})
