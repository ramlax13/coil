/**
 * A bounded, local contribution run. Neither the report nor stdout contains transport addresses,
 * keys, arbitrary log messages or command lines. Run from the repo root with npm run test:soak.
 */
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { appendFile, readdir, stat } from 'node:fs/promises'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { join } from 'node:path'
import { freemem, release } from 'node:os'
import { parseArgs, promisify } from 'node:util'
import { contribution, labProfile, MAIN, PROFILES } from './contribution'
import { ffprobeBeside } from '../src/probe'
import { binaries, isAlive, sleep } from './harness'
import { maxQuietMs } from './tone'
import { checkAlignment, maxOffsetMs } from './sync'

const { values } = parseArgs({
  options: {
    seconds: { type: 'string', default: '43200' },
    report: { type: 'string' },
    profile: { type: 'string', default: '360p' },
    'verify-backup': { type: 'boolean', default: false }
  }
})
const profile = labProfile(values.profile)
const duration = Number(values.seconds)
if (!Number.isSafeInteger(duration) || duration <= 0)
  throw new Error('Use --seconds with a positive whole number.')
const report = values.report ?? `coil-soak-${Date.now()}.ndjson`
writeFileSync(report, '', { flag: 'wx', mode: 0o600 })
const stopped = new AbortController()
let writing = Promise.resolve()
let reportFailed = false
const record = (event: string, data: object = {}) => {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...data })
  // A sync folder can lock or delay a write. Keep file I/O off the UDP receive loop.
  writing = writing
    .then(() => appendFile(report, line + '\n'))
    .catch(() => {
      reportFailed = true
      stopped.abort()
    })
  if (event !== 'sample' && event !== 'fault') console.log(line)
}

type Link = Awaited<ReturnType<typeof contribution>>
type Usage = { rss: number; privateBytes?: number; handles: number }
const mib = 1024 * 1024
const limits = {
  memoryGrowth: 128 * mib,
  handlesGrowth: 64,
  driftMs: 3000,
  stallMs: 3000,
  maxQuietMs,
  maxOffsetMs,
  logs: 64 * mib
}
const warmupSeconds = Math.min(300, Math.floor(duration / 5))
const run = promisify(execFile)

/** One query per minute, scoped to these test processes only. */
async function usage(ids: number[]): Promise<Map<number, Usage>> {
  const samples = new Map<number, Usage>()
  if (process.platform === 'win32') {
    if (!ids.every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid process list')
    const { stdout } = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-Process -Id ${ids.join(',')} -ErrorAction Stop | ForEach-Object { "{0}|{1}|{2}|{3}" -f $_.Id,$_.WorkingSet64,$_.PrivateMemorySize64,$_.HandleCount }`
      ],
      { windowsHide: true, timeout: 15_000 }
    )
    for (const line of stdout.trim().split(/\r?\n/)) {
      const parts = line.split('|').map(Number)
      if (parts.length !== 4 || !parts.every(Number.isSafeInteger)) throw new Error('Invalid resource sample')
      samples.set(parts[0]!, { rss: parts[1]!, privateBytes: parts[2]!, handles: parts[3]! })
    }
  } else if (process.platform === 'linux') {
    for (const id of ids) {
      const dir = `/proc/${id}`
      const rss = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(join(dir, 'status'), 'utf8'))?.[1]
      if (!rss) throw new Error('Missing resident memory sample')
      samples.set(id, { rss: Number(rss) * 1024, handles: (await readdir(join(dir, 'fd'))).length })
    }
  } else throw new Error('Resource sampling is available on Windows and Linux.')
  if (ids.some((id) => !samples.has(id)))
    throw new Error('A test process is missing from the resource sample')
  return samples
}

function children(link: Link) {
  const snapshot = link.engine.getSnapshot()
  const [main, backup] = link.publishers()
  const [rtmpDecode, srtDecode, udpDecode] = link.pictures.pids
  const result: Record<string, number | undefined> = {
    engine: process.pid,
    main,
    backup,
    receiver: link.platform.pid,
    hub: snapshot.hub?.pid,
    rtmpDecode,
    srtDecode,
    udpDecode
  }
  for (const w of snapshot.workers) result[w.id] = w.pid
  return Object.fromEntries(
    Object.entries(result).map(([name, id]) => {
      if (!id) throw new Error(`${name} has no live process`)
      return [name, id]
    })
  ) as Record<string, number>
}

process.once('SIGINT', () => stopped.abort())
process.once('SIGTERM', () => stopped.abort())

async function measure(link: Link, ids: Record<string, number>) {
  const problems = new Set<string>()
  const recent: ReturnType<typeof observation>[] = []
  const fail = (reason: string) => {
    if (problems.has(reason)) return
    problems.add(reason)
    record('violation', { reason, elapsedMs: elapsed() })
    // An encoder being restarted will disappear from the process table. Record evidence before
    // trying to query its old PID. No free-form messages, addresses, command lines or keys.
    if (problems.size === 1) record('fault', { recent, current: observation(), ...metrics() })
  }
  const { engine, udp } = link
  const start = performance.now()
  const scheduling = monitorEventLoopDelay({ resolution: 20 })
  scheduling.enable()
  const elapsed = () => Math.round(performance.now() - start)
  const peak = {
    rssGrowth: 0,
    privateGrowth: 0,
    handlesGrowth: 0,
    driftMs: 0,
    logs: 0,
    dropFrames: 0,
    dupFrames: 0,
    eventLoopDelayMs: 0,
    sampleGapMs: 0
  }
  const progress = await link.bytes()
  const reference = link.pictures.readings()
  const lastStamp = [udp.timing.pcr, udp.timing.video, udp.timing.audio].map((series) => ({
    series,
    at: 0,
    count: series.count
  }))
  const last = { rtmp: 0, srt: 0, udp: 0 }
  const stalls = { ...last }
  function observation() {
    const { nodes, workers } = engine.getSnapshot()
    return {
      elapsedMs: elapsed(),
      freeBytes: freemem(),
      eventLoopDelayMs: Math.round(scheduling.max / 1e6),
      sources: link.sourceClocks(),
      mainKbps: nodes.main?.stats?.bitrateKbps,
      backupKbps: nodes.backup?.stats?.bitrateKbps,
      selected: nodes.take?.selection?.active,
      udpBytes: udp.bytes,
      audio: Object.fromEntries(
        Object.entries(link.pictures.readings()).map(([id, { audio }]) => [
          id,
          {
            tone: audio.tone,
            windows: audio.windows,
            ageMs: Math.round(performance.now() - audio.last),
            lastDbfs: audio.lastDbfs,
            peakQuietMs: audio.peakQuietMs
          }
        ])
      ),
      workers: workers.map((w) => ({
        id: w.id,
        state: w.state,
        ageMs: w.stats?.progressAgeMs,
        driftMs: w.stats?.driftMs,
        lastExit: w.lastExit?.reason
      }))
    }
  }
  let active = true
  let checks = 0
  async function watch() {
    let checked = 0
    while (active && !stopped.signal.aborted) {
      const bytes = await link.bytes()
      const snapshot = engine.getSnapshot()
      recent.push(observation())
      if (recent.length > 8) recent.shift()
      const now = elapsed()
      const interval = now - checked
      peak.eventLoopDelayMs = Math.max(peak.eventLoopDelayMs, Math.round(scheduling.max / 1e6))
      peak.sampleGapMs = Math.max(peak.sampleGapMs, interval)
      if (interval > limits.stallMs) fail('receiver sampling gap')
      checked = now
      checks++
      for (const transport of ['rtmp', 'srt', 'udp'] as const) {
        if (bytes[transport] < progress[transport]) fail(transport + ' counter reset')
        if (bytes[transport] > progress[transport]) last[transport] = now
        stalls[transport] = Math.max(stalls[transport], now - last[transport])
        if (stalls[transport] >= limits.stallMs) fail(transport + ' receiver stalled')
        progress[transport] = bytes[transport]
      }
      if (snapshot.status !== 'running' || !snapshot.hub) fail('engine or hub stopped')
      for (const id of ['main', 'backup', 'take']) {
        if (snapshot.nodes[id]?.state !== 'running') fail(id + ' stopped receiving the expected feed')
      }
      for (const w of [snapshot.hub, ...snapshot.workers]) {
        if (!w) continue
        if (w.state !== 'running' || w.restarts !== 0 || w.pid !== ids[w.id])
          fail(w.id + ' changed state or restarted')
        peak.driftMs = Math.max(peak.driftMs, Math.abs(w.stats?.driftMs ?? 0))
        peak.dropFrames = Math.max(peak.dropFrames, w.stats?.dropFrames ?? 0)
        peak.dupFrames = Math.max(peak.dupFrames, w.stats?.dupFrames ?? 0)
      }
      const pictures = link.pictures.readings()
      for (const channel of ['rtmp', 'srt', 'udp'] as const) {
        const picture = pictures[channel]
        if (
          picture.colour !== 'red' ||
          picture.since !== reference[channel].since ||
          picture.closed ||
          performance.now() - picture.last > limits.stallMs ||
          picture.peakGapMs > limits.stallMs
        )
          fail(channel + ' decoded picture stalled or changed')
        if (performance.now() - picture.lastPulse > limits.stallMs || picture.peakPulseGapMs > limits.stallMs)
          fail(channel + ' reference marker froze')
        const { audio } = picture
        if (audio.peakQuietMs > limits.maxQuietMs) fail(channel + ' gap in continuous tone')
        if (
          audio.tone !== MAIN.tone ||
          audio.since !== reference[channel].audio.since ||
          performance.now() - audio.last > limits.stallMs ||
          audio.peakGapMs > limits.stallMs
        )
          fail(channel + ' audio stalled or changed')
      }
      if (peak.driftMs > limits.driftMs) fail('media clock drift')
      for (const stamp of lastStamp) {
        const { series } = stamp
        if (series.count > stamp.count) {
          stamp.count = series.count
          stamp.at = now
        }
        if (now - stamp.at > limits.stallMs) fail('UDP program clock stopped')
        if (
          series.backwards ||
          series.resets ||
          series.repeated ||
          series.maxStepMs > 500 ||
          udp.timing.invalid
        )
          fail('UDP program timestamp discontinuity')
      }
      if (udp.maxGapMs > limits.stallMs || udp.invalid || udp.breaks) fail('UDP program continuity')
      if (stopped.signal.aborted) break
      await sleep(1000)
    }
  }
  let baseline: Map<number, Usage> | undefined
  let samples = 0
  let verifications = 0
  const metrics = () => ({
    elapsedMs: elapsed(),
    checks,
    samples,
    verifications,
    bytes: { ...progress },
    stalls: { ...stalls },
    peak: { ...peak },
    pictures: Object.fromEntries(
      Object.entries(link.pictures.readings()).map(([id, s]) => [
        id,
        {
          decoded: s.decoded,
          peakGapMs: s.peakGapMs,
          markerChanges: s.pulses,
          peakMarkerGapMs: s.peakPulseGapMs,
          audioWindows: s.audio.windows,
          tone: s.audio.tone,
          peakAudioGapMs: s.audio.peakGapMs,
          peakQuietMs: s.audio.peakQuietMs
        }
      ])
    ),
    timing: udp.timing.summary(),
    udp: {
      maxGapMs: udp.maxGapMs,
      invalid: udp.invalid,
      continuityErrors: udp.breaks,
      packets: Object.fromEntries(udp.packets)
    }
  })
  async function sample() {
    const resources = await usage(Object.values(ids)).catch(() => {
      const gone = Object.entries(ids)
        .filter(([, pid]) => !isAlive(pid))
        .map(([name]) => name)
      fail(gone.length ? 'process exited: ' + gone.join(', ') : 'resource sample failed')
      return null
    })
    if (!resources) return
    if (!baseline && elapsed() >= warmupSeconds * 1000) baseline = resources
    const usageByName: Record<string, Usage> = {}
    for (const [label, pid] of Object.entries(ids)) {
      const value = resources.get(pid)!
      usageByName[label] = value
      const base = baseline?.get(pid)
      if (!base) continue
      const rss = value.rss - base.rss
      const privateGrowth = (value.privateBytes ?? 0) - (base.privateBytes ?? 0)
      const handles = value.handles - base.handles
      peak.rssGrowth = Math.max(peak.rssGrowth, rss)
      peak.privateGrowth = Math.max(peak.privateGrowth, privateGrowth)
      peak.handlesGrowth = Math.max(peak.handlesGrowth, handles)
      if (Math.max(rss, privateGrowth) > limits.memoryGrowth) fail(label + ' memory growth')
      if (handles > limits.handlesGrowth) fail(label + ' handle growth')
    }
    const dir = join(link.stateDir, 'logs')
    const sizes = await Promise.all(
      (await readdir(dir)).map(async (name) => (await stat(join(dir, name))).size)
    )
    const logs = sizes.reduce((n, size) => n + size, 0)
    peak.logs = Math.max(peak.logs, logs)
    if (logs > limits.logs) fail('log size')
    samples++
    const { workers } = engine.getSnapshot()
    record('sample', {
      ...metrics(),
      sources: link.sourceClocks(),
      usageByName,
      logs,
      workers: workers.map((w) => ({ id: w.id, state: w.state, restarts: w.restarts, stats: w.stats }))
    })
  }
  async function verify() {
    const result = await link.verify(MAIN, true)
    verifications++
    record('decoded', { elapsedMs: elapsed(), result })
    for (const path of ['srt', 'rtmp', 'udp'] as const) checkAlignment(result[path].sync, path)
  }

  const unsubscribe = engine.on((event) => {
    if (event.type === 'alert' && event.severity !== 'info')
      fail(`engine ${event.severity} on ${event.workerId ?? event.nodeIds?.join(',') ?? 'pipeline'}`)
  })
  const monitoring = watch().catch(() => fail('watchdog failed'))
  try {
    await sample()
    if (!problems.size) await verify()
    let nextVerification = 3600_000
    const period = Math.min(60_000, Math.max(2_000, 1000 * warmupSeconds))
    let nextSample = period
    while (elapsed() < duration * 1000 && !stopped.signal.aborted && !problems.size) {
      if (elapsed() >= nextSample) {
        await sample()
        nextSample += period
      }
      if (elapsed() >= nextVerification && elapsed() + 30_000 < duration * 1000) {
        await verify()
        nextVerification += 3600_000
      }
      await sleep(Math.min(1000, Math.max(0, duration * 1000 - elapsed())))
    }
    if (stopped.signal.aborted) fail('interrupted')
    if (!problems.size) await verify()
    await sample()
  } catch {
    fail('evidence collection failed')
  } finally {
    active = false
    scheduling.disable()
    unsubscribe()
    await monitoring
  }
  // Catch a dropout in a final window received between the last poll and shutdown.
  for (const [channel, { audio }] of Object.entries(link.pictures.readings()))
    if (audio.peakQuietMs > limits.maxQuietMs) fail(channel + ' gap in continuous tone')
  if ([udp.timing.audio, udp.timing.video, udp.timing.pcr].some((s) => !s.count))
    fail('missing program timestamps')
  if (checks < 2 || samples < 2 || verifications < 2 || elapsed() < duration * 1000)
    fail('incomplete measurement')
  return { ...metrics(), problems: [...problems] }
}

async function main() {
  const ffmpeg = (
    await run(binaries.ffmpeg!, ['-version'], { windowsHide: true, timeout: 10000 })
  ).stdout.split(/\s+/)[2]
  const hub = (
    await run(binaries.mediamtx!, ['--version'], { windowsHide: true, timeout: 10000 })
  ).stdout.trim()
  const ffprobe = (
    await run(ffprobeBeside(binaries.ffmpeg!), ['-version'], { windowsHide: true, timeout: 15000 })
  ).stdout.split(/\s+/)[2]
  record('start', {
    duration,
    warmupSeconds,
    profile: PROFILES[profile],
    verifyBackup: values['verify-backup'],
    limits,
    platform: process.platform,
    os: release(),
    arch: process.arch,
    node: process.version,
    ffmpeg,
    ffprobe,
    hub
  })
  const link = await contribution(2, 'srt', profile, values['verify-backup'])
  let ids: Record<string, number> = {}
  let result
  try {
    ids = children(link)
    record('connected', { processes: Object.keys(ids) })
    result = await measure(link, ids)
  } finally {
    await link.close()
  }
  if (Object.values(ids).some((pid) => pid !== process.pid && isAlive(pid)))
    result.problems.push('child process survived shutdown')
  record('finish', { ...result, passed: result.problems.length === 0 })
  if (result.problems.length) process.exitCode = 1
}
main()
  .catch((err: unknown) => {
    // Keep reports safe to share. In particular, never serialize a child-process error or argv.
    record('aborted', { error: err instanceof Error ? err.name : 'Error' })
    console.error('Contribution test aborted. Check the last completed event and local binary versions.')
    process.exitCode = 1
  })
  .finally(async () => {
    await writing
    if (reportFailed) {
      console.error('The soak report could not be written completely.')
      process.exitCode = 1
    }
  })
