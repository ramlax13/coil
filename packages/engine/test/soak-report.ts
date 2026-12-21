import { z } from 'zod'
import { maxOffsetMs } from './sync'
import { maxQuietMs } from './tone'

// Read only the measurements we can check. A report is an input file and
// may contain arbitrary extra text. Do not copy strings to the summary.
const count = z.int().nonnegative()
const positive = z.int().positive()
const time = z.number().nonnegative()
const zero = z.literal(0)
const routes = ['rtmp', 'srt', 'udp'] as const
const perRoute = <T extends z.ZodType>(value: T) => z.object({ rtmp: value, srt: value, udp: value })
const event = z.looseObject({
  event: z.enum(['start', 'connected', 'decoded', 'sample', 'violation', 'fault', 'aborted', 'finish'])
})
const limits = z.object({
  memoryGrowth: positive.max(128 * 1024 * 1024),
  handlesGrowth: positive.max(64),
  driftMs: positive.max(3000),
  stallMs: positive.max(3000),
  maxQuietMs: positive.max(maxQuietMs),
  maxOffsetMs: positive.max(maxOffsetMs),
  logs: positive.max(64 * 1024 * 1024)
})
const start = z.object({
  duration: positive,
  profile: z.object({ width: positive, height: positive, fps: z.number().positive() }),
  warmupSeconds: count,
  limits
})
const clock = z.object({
  count: positive,
  backwards: zero,
  repeated: zero,
  resets: zero,
  maxStepMs: time.max(500)
})
const measurements = z.object({
  elapsedMs: count,
  checks: count,
  samples: positive,
  verifications: count,
  bytes: perRoute(positive),
  stalls: perRoute(time),
  peak: z.object({
    rssGrowth: count,
    privateGrowth: count,
    handlesGrowth: count,
    logs: count,
    driftMs: time,
    sampleGapMs: time,
    dropFrames: count,
    dupFrames: count
  }),
  pictures: perRoute(
    z.object({
      decoded: positive,
      markerChanges: count,
      audioWindows: positive,
      tone: z.literal(440),
      peakQuietMs: time,
      peakGapMs: time,
      peakMarkerGapMs: time,
      peakAudioGapMs: time
    })
  ),
  timing: z.object({ pcr: clock, video: clock, audio: clock, invalid: zero }),
  udp: z.object({ maxGapMs: time, invalid: zero, continuityErrors: zero })
})
const sample = z.object({
  usageByName: z.record(z.string(), z.object({ rss: count, handles: count })),
  workers: z.array(z.object({ id: z.string(), state: z.literal('running'), restarts: zero }))
})
const signal = {
  pixel: z.tuple([count.min(170).max(255), count.max(90), count.max(90)]),
  sync: z.object({ markers: count.min(2), minMs: z.int(), maxMs: z.int() })
}
const hubPath = z.object({
  ...signal,
  picture: z.object({
    video: z.object({ codec: z.literal('h264'), width: positive, height: positive }),
    audio: z.object({ codec: z.literal('aac'), sampleRate: z.literal(48000) })
  }),
  audio: z.tuple([z.object({ hz: z.literal(440) })])
})
const decoded = z.object({
  elapsedMs: count,
  result: z.object({
    rtmp: hubPath,
    srt: hubPath,
    udp: z.object({
      ...signal,
      tracks: z.tuple([z.object({ hz: z.literal(440), pid: z.literal(482), language: z.literal('eng') })]),
      program: z.object({
        serviceId: z.literal(7),
        pmtPid: z.literal(480),
        pcrPid: z.literal(481),
        videoPid: z.literal(481)
      })
    })
  })
})

function withinLimits(m: z.infer<typeof measurements>, l: z.infer<typeof limits>) {
  const p = m.peak
  return (
    Math.max(p.rssGrowth, p.privateGrowth) <= l.memoryGrowth &&
    p.handlesGrowth <= l.handlesGrowth &&
    p.logs <= l.logs &&
    p.driftMs <= l.driftMs &&
    Math.max(p.sampleGapMs, m.udp.maxGapMs) <= l.stallMs &&
    routes.every((id) => {
      const r = m.pictures[id]
      return (
        r.peakQuietMs <= l.maxQuietMs &&
        m.stalls[id] < l.stallMs &&
        Math.max(r.peakGapMs, r.peakMarkerGapMs, r.peakAudioGapMs) <= l.stallMs
      )
    })
  )
}

function inspect(lines: string[], minimum: number) {
  const records = lines.map((line) => event.parse(JSON.parse(line)))
  const samples = records.filter((r) => r.event === 'sample').length
  const decodes = records.filter((r) => r.event === 'decoded').length
  const counts = { samples, decodes }
  const last = records.at(-1)
  if (
    records.some(
      (r) =>
        ['aborted', 'violation', 'fault'].includes(r.event) ||
        (r.event === 'finish' && (r.passed === false || (Array.isArray(r.problems) && r.problems.length)))
    )
  )
    return { status: 'failed', ...counts } as const
  if (
    records[0]?.event !== 'start' ||
    records.some(
      (r, i) =>
        (r.event === 'start' && i !== 0) ||
        (r.event === 'connected' && i !== 1) ||
        (r.event === 'finish' && r !== last)
    )
  )
    throw Error()
  if (last?.event !== 'finish') return { status: 'incomplete', ...counts } as const
  if (
    records[1]?.event !== 'connected' ||
    records[2]?.event !== 'sample' ||
    records.at(-2)?.event !== 'sample' ||
    samples < 2 ||
    decodes < 2
  )
    throw Error()
  const { duration, profile, limits: l, warmupSeconds } = start.parse(records[0])
  const ids = z.array(z.string()).parse(records[1].processes)
  const workers = ['encode:program', ...routes.map((id) => 'egress:' + id)]
  const required = [
    'engine',
    'hub',
    'main',
    'backup',
    'receiver',
    ...routes.map((id) => id + 'Decode'),
    ...workers
  ]
  if (new Set(ids).size !== ids.length || !required.every((id) => ids.includes(id))) throw Error()
  z.object({ passed: z.literal(true), problems: z.array(z.unknown()).length(0) }).parse(last)

  let n = 0,
    elapsed = 0,
    sampleAt = 0,
    peakOffsetMs = 0
  const decodedAt: number[] = []
  let previous: z.infer<typeof measurements> | undefined
  const period = Math.min(60000, Math.max(2000, warmupSeconds * 1000))
  for (const r of records.slice(2)) {
    if (r.event === 'decoded') {
      const d = decoded.parse(r)
      if (d.elapsedMs <= elapsed) throw Error()
      elapsed = d.elapsedMs
      decodedAt.push(elapsed)
      for (const { picture } of [d.result.rtmp, d.result.srt]) {
        if (picture.video.width !== profile.width || picture.video.height !== profile.height) throw Error()
      }
      for (const id of routes) {
        const { minMs, maxMs } = d.result[id].sync
        if (minMs > maxMs) throw Error()
        peakOffsetMs = Math.max(peakOffsetMs, Math.abs(minMs), Math.abs(maxMs))
      }
      continue
    }
    const m = measurements.parse(r)
    if (r.event === 'sample') {
      const { workers: running, usageByName } = sample.parse(r)
      if (
        !ids.every((id) => Object.hasOwn(usageByName, id)) ||
        !workers.every((id) => running.some((w) => w.id === id))
      )
        throw Error()
      // A scheduled media verification can hold off a sample while the
      // independent one-second watchdog keeps checking all three paths.
      if (m.elapsedMs - sampleAt > period + 30000) throw Error()
      sampleAt = m.elapsedMs
      n++
    }
    const prior = previous
    if (
      m.samples !== n ||
      m.verifications !== decodedAt.length ||
      m.elapsedMs < elapsed ||
      (prior && (m.checks < prior.checks || routes.some((id) => m.bytes[id] < prior.bytes[id])))
    )
      throw Error()
    if (!withinLimits(m, l) || peakOffsetMs > l.maxOffsetMs) return { status: 'failed', ...counts } as const
    elapsed = m.elapsedMs
    previous = m
  }
  const goal = duration * 1000
  if (
    !previous ||
    elapsed < goal ||
    sampleAt < goal ||
    decodedAt.at(-1)! < goal ||
    previous.checks < Math.max(2, Math.ceil(goal / l.stallMs))
  )
    throw Error()
  // Initial decode, then hourly while more than 30 s remains, then a
  // separate final decode. Closely spaced duplicates cannot fill a missing hour.
  const intermediate = Math.max(0, Math.ceil((goal - 30000) / 3600000) - 1)
  if (
    decodes !== intermediate + 2 ||
    decodedAt[0]! > 30000 ||
    decodedAt.slice(1, -1).some((t, i) => t < (i + 1) * 3600000 || t > (i + 1) * 3600000 + 30000)
  )
    throw Error()

  return {
    status: duration < minimum ? 'short' : 'passed',
    ...counts,
    profile,
    duration,
    elapsedMs: elapsed,
    checks: previous.checks,
    peakOffsetMs,
    peakQuietMs: Math.max(...routes.map((id) => previous.pictures[id].peakQuietMs)),
    udpGapMs: previous.udp.maxGapMs,
    udpContinuityErrors: previous.udp.continuityErrors,
    peak: previous.peak
  } as const
}

export function summarizeSoak(report: string, minimum = 43200) {
  try {
    if (!Number.isSafeInteger(minimum) || minimum <= 0) throw Error()
    return inspect(report.trim().split(/\r?\n/), minimum)
  } catch {
    return { status: 'invalid' } as const
  }
}
