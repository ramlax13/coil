import { expect, it } from 'vitest'
import { summarizeSoak } from './soak-report'

const routes = ['rtmp', 'srt', 'udp']
const workers = ['encode:program', ...routes.map((id) => 'egress:' + id)]
const processes = [
  'engine',
  'hub',
  'main',
  'backup',
  'receiver',
  'rtmpDecode',
  'srtDecode',
  'udpDecode',
  ...workers
]
const perRoute = <T>(value: T) => ({ rtmp: value, srt: value, udp: value })
const start = {
  event: 'start',
  duration: 120,
  warmupSeconds: 24,
  profile: { width: 640, height: 360, fps: 29.97 },
  limits: {
    memoryGrowth: 134217728,
    handlesGrowth: 64,
    logs: 67108864,
    driftMs: 3000,
    stallMs: 3000,
    maxQuietMs: 20,
    maxOffsetMs: 100
  }
}

function metrics(elapsedMs: number, samples: number, verifications: number) {
  const clock = { count: elapsedMs, backwards: 0, repeated: 0, resets: 0, maxStepMs: 145 }
  return {
    elapsedMs,
    samples,
    verifications,
    checks: Math.ceil(elapsedMs / 1000),
    bytes: perRoute(100 * elapsedMs),
    stalls: perRoute(150),
    peak: {
      rssGrowth: 1024,
      privateGrowth: 1024,
      handlesGrowth: 1,
      logs: 1200,
      driftMs: 150,
      sampleGapMs: 1020,
      dropFrames: 0,
      dupFrames: 6
    },
    pictures: perRoute({
      decoded: elapsedMs,
      markerChanges: 3,
      audioWindows: 3,
      tone: 440,
      peakQuietMs: 0.125,
      peakGapMs: 120,
      peakMarkerGapMs: 650,
      peakAudioGapMs: 675
    }),
    timing: { pcr: clock, audio: clock, video: clock, invalid: 0 },
    udp: { maxGapMs: 110, invalid: 0, continuityErrors: 0 }
  }
}
function sample(elapsedMs: number, samples: number, verifications: number) {
  return {
    event: 'sample',
    ...metrics(elapsedMs, samples, verifications),
    usageByName: Object.fromEntries(processes.map((id) => [id, { rss: 1024, handles: 11 }])),
    workers: workers.map((id) => ({ id, state: 'running', restarts: 0 }))
  }
}
function decode(elapsedMs: number, minMs = -14, maxMs = 18) {
  const signal = { pixel: [253, 0, 0], sync: { markers: 3, minMs, maxMs } }
  const path = {
    ...signal,
    picture: {
      video: { codec: 'h264', width: 640, height: 360 },
      audio: { codec: 'aac', sampleRate: 48000 }
    },
    audio: [{ hz: 440 }]
  }
  const udp = {
    ...signal,
    tracks: [{ hz: 440, pid: 482, language: 'eng' }],
    program: { serviceId: 7, pmtPid: 480, pcrPid: 481, videoPid: 481 }
  }
  return { event: 'decoded', elapsedMs, result: { rtmp: path, srt: path, udp } }
}
const connected = { event: 'connected', processes }
const finish = { event: 'finish', ...metrics(128000, 6, 2), passed: true, problems: [] }
const pilot: Record<string, unknown>[] = [
  start,
  connected,
  sample(450, 1, 0),
  decode(8100),
  sample(24500, 2, 1),
  sample(48500, 3, 1),
  sample(72500, 4, 1),
  sample(96500, 5, 1),
  decode(127000, -25),
  sample(127500, 6, 2),
  finish
]
const report = (items: unknown[]) => items.map((r) => JSON.stringify(r)).join('\r\n') + '\r\n'

it('requires a twelve-hour run by default even with a passing pilot', () => {
  expect(summarizeSoak(report(pilot)).status).toBe('short')
  expect(summarizeSoak(report(pilot), 120)).toMatchObject({
    status: 'passed',
    duration: 120,
    checks: 128,
    samples: 6,
    decodes: 2,
    peakOffsetMs: 25,
    peakQuietMs: 0.125,
    udpGapMs: 110
  })
})
it('requires the whole sequence and suppresses arbitrary report text', () => {
  expect(summarizeSoak(report(pilot.slice(0, -1))).status).toBe('incomplete')
  for (const event of ['fault', 'violation', 'aborted']) {
    const summary = summarizeSoak(
      report([...pilot.slice(0, -1), { event, reason: 'do-not-echo' }, finish]),
      120
    )
    expect(summary.status).toBe('failed')
    expect(JSON.stringify(summary)).not.toContain('do-not-echo')
  }
  const withExtras = pilot.map((row) => ({ ...row, extra: 'do-not-echo' }))
  const summary = summarizeSoak(report(withExtras), 120)
  expect(summary.status).toBe('passed')
  expect(JSON.stringify(summary)).not.toContain('do-not-echo')
  expect(summarizeSoak(report(pilot) + '{"secret":"trunc', 120).status).toBe('invalid')
})
it('rejects missing evidence, a duplicated finish, bad timing, quiet audio and restarts', () => {
  const bad = sample(48500, 3, 1)
  bad.workers[0]!.restarts = 1
  const wrongProgram = decode(8100)
  wrongProgram.result.udp.program.serviceId = 8
  for (const rows of [
    pilot.slice(1),
    pilot.toSpliced(5, 1),
    pilot.toSpliced(5, 1, bad),
    pilot.toSpliced(3, 1, wrongProgram),
    pilot.toSpliced(5, 1, sample(22000, 3, 1)),
    pilot.toSpliced(3, 1, decode(8100, -101)),
    pilot.toSpliced(3, 1, decode(8100, 27, 26)),
    [...pilot, finish],
    pilot.toSpliced(-1, 1, { ...finish, passed: false }),
    pilot.toSpliced(-1, 1, { ...finish, problems: ['child still running'] }),
    pilot.toSpliced(-1, 1, { ...finish, udp: { ...finish.udp, continuityErrors: 1 } }),
    pilot.toSpliced(-1, 1, {
      ...finish,
      pictures: { ...finish.pictures, srt: { ...finish.pictures.srt, peakQuietMs: 21 } }
    }),
    pilot.toSpliced(0, 1, { ...start, limits: { ...start.limits, maxOffsetMs: undefined } })
  ])
    expect(summarizeSoak(report(rows), 120).status).not.toBe('passed')
})

it('requires a separate decode after each hourly boundary and after the finish time', () => {
  const rows: unknown[] = [
    { ...start, duration: 7200, warmupSeconds: 300 },
    connected,
    sample(500, 1, 0),
    decode(8000)
  ]
  for (let minute = 1; minute < 120; minute++) {
    rows.push(sample(minute * 60000 + 500, minute + 1, minute > 60 ? 2 : 1))
    if (minute === 60) rows.push(decode(3608000))
  }
  rows.push(decode(7208000), sample(7208500, 121, 3), { ...finish, ...metrics(7209000, 121, 3) })
  expect(summarizeSoak(report(rows), 7200).status).toBe('passed')
  const index = rows.findIndex((row) => (row as { elapsedMs: number }).elapsedMs === 3608000)
  expect(summarizeSoak(report(rows.toSpliced(index, 1, decode(3659000))), 7200).status).toBe('invalid')
  expect(summarizeSoak(report(rows.toSpliced(-3, 1, decode(7199000))), 7200).status).toBe('invalid')
})
