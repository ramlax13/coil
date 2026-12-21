/** A measured switch rehearsal on loopback. No capture, external destinations or stored keys. */
import { parseArgs } from 'node:util'
import { BACKUP, contribution, labProfile, MAIN, OUTPUTS, PROFILES } from './contribution'
import { waitFor, worker } from './harness'
import { checkAlignment } from './sync'

const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: '720p' },
    primary: { type: 'string', default: 'srt' },
    cycles: { type: 'string', default: '1' }
  }
})

const cancelled = new AbortController()
process.once('SIGINT', () => cancelled.abort())
process.once('SIGTERM', () => cancelled.abort())
const mark = (since: number) => Math.round(performance.now() - since)
const paths = ['rtmp', 'srt', 'udp'] as const
let stage = 'settings'

async function rehearse() {
  const profile = labProfile(values.profile)
  const { width, height, fps, kbps } = PROFILES[profile]
  const primary = values.primary
  const cycles = Number(values.cycles)
  if (primary !== 'srt' && primary !== 'udp') throw new Error('Choose --primary srt or udp.')
  if (!Number.isSafeInteger(cycles) || cycles < 1)
    throw new Error('Use --cycles with a positive whole number.')
  console.log(`Coil  /  Local rehearsal  /  ${width}×${height} at ${fps} fps  /  H.264 ${kbps} kb/s + AAC`)
  console.log(`${primary.toUpperCase()} main  ·  RTMP standby  →  one program  →  RTMP, SRT and UDP`)
  console.log('Both inputs are synthetic. All receivers run on this computer.')
  stage = 'starting the hub, senders, detectors and receivers'
  const link = await contribution(2, primary, profile, true)
  const { engine, udp, pictures } = link
  const state = () => engine.getSnapshot()
  const selection = () => state().nodes.take?.selection
  const outputs = () => OUTPUTS.map((id) => worker(state(), id))
  const pids = outputs().map((w) => w.pid)
  const verify = async (signal: typeof MAIN | typeof BACKUP) => {
    cancelled.signal.throwIfAborted()
    const bytes = await link.bytes()
    const receivers = await link.verify(signal, true)
    const after = await link.bytes()
    if (paths.some((p) => after[p] <= bytes[p])) throw new Error('A receiver stopped getting bytes.')
    if (outputs().some((w, i) => w.pid !== pids[i] || w.restarts || w.state !== 'running'))
      throw new Error('An output stopped or restarted.')
    if (
      udp.breaks ||
      udp.invalid ||
      udp.timing.invalid ||
      [udp.timing.video, udp.timing.audio, udp.timing.pcr].some((s) => !s.count || s.backwards || s.resets)
    )
      throw new Error('UDP program continuity or timestamp error.')
    if (udp.maxGapMs >= 5000) throw new Error('UDP delivery paused for five seconds or more.')
    console.log('  Audio minus picture timestamp in ms. Negative means audio leads.')
    console.table(
      paths.map((key) => ({
        output: key.toUpperCase(),
        ...receivers[key].sync
      }))
    )
    for (const key of paths) checkAlignment(receivers[key].sync, key)
    const expected = signal === MAIN ? 'running' : 'backup'
    const statuses = state().outputs
    if (statuses?.length !== 3 || statuses.some((o) => o.state !== expected))
      throw new Error('The operator view disagrees with the decoded program.')
    console.log(
      `  All receivers verified ${signal.colour} with motion and ${signal.tone} Hz. UDP program 7, video PID 481, audio PID 482.`
    )
  }
  try {
    stage = 'confirming the initial program'
    await verify(MAIN)
    for (let cycle = 1; cycle <= cycles; cycle++) {
      stage = 'waiting for a healthy RTMP standby'
      await waitFor(stage, () => selection()?.backupReady === true, 15000)
      console.log(`\nCycle ${cycle} of ${cycles}  /  Removing the ${primary.toUpperCase()} sender`)
      stage = 'automatic selection of standby'
      const lostAt = performance.now()
      await link.dropMain()
      await waitFor(stage, () => selection()?.active === 'backup', 15000, 50)
      const selected = mark(lostAt)
      stage = 'receiving the RTMP standby'
      const backup = await pictures.expectPicture('blue', 15000)
      const sound = await pictures.expectTone(BACKUP.tone)
      const rows = paths.map((key) => ({
        output: key.toUpperCase(),
        pictureMs: Math.round(backup[key].since - lostAt),
        toneMs: Math.round(sound[key].audio.since - lostAt)
      }))
      console.log(`  Selected standby after ${selected} ms. Receiver times start at sender removal.`)
      console.table(rows)
      if (selected >= 5000 || rows.some((r) => r.pictureMs >= 7000))
        throw new Error('Switch or decoded picture exceeded the rehearsal limit.')
      stage = 'checking the standby program'
      await verify(BACKUP)
      cancelled.signal.throwIfAborted()
      stage = 'reconnecting main'
      link.startMain()
      await waitFor(stage, () => selection()?.mainReady === true, 30000, 50)
      const returnedAt = performance.now()
      stage = 'holding main before return'
      await waitFor(stage, () => selection()?.active === 'main', 20000, 50)
      const held = mark(returnedAt)
      if (held < 3500) throw new Error('Main returned before its four-second stability hold.')
      stage = 'verifying the recovered program'
      await verify(MAIN)
      console.log(
        `  Returned after ${held} ms of observed main readiness. Longest UDP receive gap ${udp.maxGapMs} ms.`
      )
    }
    cancelled.signal.throwIfAborted()
    const { video, audio, pcr } = udp.timing
    console.log(
      `  Largest clock steps in ms  /  PCR ${pcr.maxStepMs}  ·  video ${video.maxStepMs}  ·  audio ${audio.maxStepMs}`
    )
    stage = 'shutting down'
  } finally {
    await link.close()
  }
  console.log(
    '\nPASS  ·  No sending worker restarted. No UDP continuity errors or backward program timestamps.'
  )
  console.log(
    'Loopback timing includes decoding and buffering. Confirm independently on the production route.'
  )
}

rehearse().catch((error: unknown) => {
  console.error(cancelled.signal.aborted ? 'Rehearsal cancelled.' : `Rehearsal failed while ${stage}.`)
  if (!cancelled.signal.aborted && error instanceof Error) console.error(error.message)
  process.exitCode = 1
})
