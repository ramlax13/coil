import { it, expect } from 'vitest'
import { BACKUP, contribution, MAIN, OUTPUTS } from './contribution'
import { isAlive, sleep, waitFor, worker } from './harness'

it('keeps SRT, RTMP and UDP on one program through loss and return of a live SRT contribution', async () => {
  const link = await contribution()
  const { engine, udp } = link
  const take = () => engine.getSnapshot().nodes.take!
  const settled = () => engine.getSnapshot().nodes.program?.state === 'running'
  const outputs = () => OUTPUTS.map((id) => worker(engine.getSnapshot(), id))
  const before = outputs().map((w) => w.pid)
  const children = [...engine.getSnapshot().workers.map((w) => w.pid), engine.getSnapshot().hub?.pid]
  try {
    await link.verify(MAIN)
    expect(engine.getSnapshot().outputs?.map((o) => o.state)).toEqual(['running', 'running', 'running'])
    const initial = await link.bytes()
    const lostAt = performance.now()
    await link.dropMain()
    const switched = await waitFor('switch to RTMP backup', () => take().state === 'degraded', 15000)
    // The sender can disappear without a clean close. Waiting for the hub's transport timeout
    // created a ten-second hole in all three feeds. Allow two seconds plus polling and scheduling.
    expect(switched).toBeLessThan(5000)
    const standbyFrames = await link.pictures.expectPicture('blue')
    const toPicture = Object.values(standbyFrames).map((frame) => Math.round(frame.since - lostAt))
    expect(Math.max(...toPicture)).toBeLessThan(7000)
    await waitFor('standby program', settled, 15000)
    await link.verify(BACKUP)
    expect(engine.getSnapshot().outputs?.map((o) => o.state)).toEqual(['backup', 'backup', 'backup'])
    const standby = await link.bytes()
    link.startMain()
    await waitFor('SRT recovered', () => engine.getSnapshot().nodes.main?.state === 'running')
    const recovered = await waitFor('return to primary', () => take().state === 'running', 15000)
    expect(recovered).toBeGreaterThanOrEqual(3500)
    await waitFor('recovered primary program', settled, 15000)
    await link.verify(MAIN)
    expect(engine.getSnapshot().outputs?.map((o) => o.state)).toEqual(['running', 'running', 'running'])
    expect(
      engine
        .getSnapshot()
        .incidents?.filter((e) => e.kind === 'switch')
        .map((e) => e.severity)
    ).toEqual(['warning', 'info'])
    const end = await link.bytes()
    for (const id of ['rtmp', 'srt', 'udp'] as const) {
      expect(standby[id]).toBeGreaterThan(initial[id])
      expect(end[id]).toBeGreaterThan(standby[id])
    }
    expect(outputs().map((w) => w.pid)).toEqual(before)
    expect(outputs().every((w) => w.state === 'running' && w.restarts === 0)).toBe(true)
    expect(udp.invalid).toBe(0)
    expect(udp.timing.invalid).toBe(0)
    for (const series of [udp.timing.pcr, udp.timing.video, udp.timing.audio]) {
      expect(series.count).toBeGreaterThan(50)
      expect(series.backwards).toBe(0)
    }
    expect(udp.breaks).toBe(0)
    expect(udp.maxGapMs).toBeLessThan(5000)
    console.log(
      'SRT loss to switch (ms)',
      switched,
      'RTMP/SRT/UDP first stable backup pictures (ms)',
      toPicture,
      'return hold (ms)',
      recovered,
      'longest UDP receive gap (ms)',
      udp.maxGapMs,
      'program timing',
      udp.timing.summary()
    )
  } finally {
    await link.close()
  }
  expect(children.some((pid) => isAlive(pid))).toBe(false)
}, 150000)

it('detects a silent UDP input, chooses the RTMP standby and returns without replacing outputs', async () => {
  const link = await contribution(2, 'udp')
  const { engine, udp } = link
  try {
    const take = () => engine.getSnapshot().nodes.take!
    const outputs = () => OUTPUTS.map((id) => worker(engine.getSnapshot(), id).pid)
    const pids = outputs()
    expect((await link.preflight()).filter((d) => d.severity === 'error')).toEqual([])
    await link.verify(MAIN)
    await link.dropMain()
    const switched = await waitFor('silent UDP taken off air', () => take().state === 'degraded', 15000)
    expect(switched).toBeLessThan(5000)
    await waitFor('RTMP program', () => engine.getSnapshot().nodes.program?.state === 'running')
    await link.verify(BACKUP)
    link.startMain()
    await waitFor('primary returns after its hold', () => take().state === 'running', 30000)
    await waitFor('UDP program', () => engine.getSnapshot().nodes.program?.state === 'running')
    await link.verify(MAIN)
    expect(outputs()).toEqual(pids)
    expect(udp.breaks + udp.invalid).toBe(0)
    expect(udp.maxGapMs).toBeLessThan(5000)
    console.log('UDP loss to switch (ms)', switched, 'longest UDP receive gap (ms)', udp.maxGapMs)
  } finally {
    await link.close()
  }
}, 150_000)

it('covers dead air during a longer hold, without taking a dead standby', async () => {
  const link = await contribution(7)
  const { engine, udp } = link
  try {
    const messages: string[] = []
    const unsubscribe = engine.on((event) => {
      if (event.type === 'alert') messages.push(event.message)
    })
    const before = OUTPUTS.map((id) => worker(engine.getSnapshot(), id).pid)
    await link.dropMain()
    const lost = await waitFor(
      'main loss during the hold',
      () => engine.getSnapshot().nodes.take?.state === 'waiting',
      5000
    )
    expect(lost).toBeLessThan(5000)
    await sleep(1800)
    const bytes = await link.bytes()
    await sleep(1000)
    const next = await link.bytes()
    for (const id of ['rtmp', 'srt', 'udp'] as const) expect(next[id]).toBeGreaterThan(bytes[id])
    expect(engine.getSnapshot().nodes.take?.detail).toContain('switching to backup')
    expect(engine.getSnapshot().outputs?.map((o) => o.state)).toEqual(['fallback', 'fallback', 'fallback'])
    await link.dropBackup()
    await waitFor('unavailable standby', () => engine.getSnapshot().nodes.backup?.state !== 'running')
    await sleep(5500)
    expect(engine.getSnapshot().nodes.take?.state).toBe('waiting')
    expect(messages.join(' ')).not.toContain('now using the backup')
    link.startMain()
    await waitFor(
      'primary resumes without a switch',
      () => engine.getSnapshot().nodes.take?.state === 'running'
    )
    await waitFor('encoder resumes', () => engine.getSnapshot().nodes.program?.state === 'running')
    await link.verify(MAIN)
    expect(OUTPUTS.map((id) => worker(engine.getSnapshot(), id).pid)).toEqual(before)
    expect(udp.breaks + udp.invalid).toBe(0)
    expect(udp.maxGapMs).toBeLessThan(5000)
    unsubscribe()
  } finally {
    await link.close()
  }
}, 120_000)
