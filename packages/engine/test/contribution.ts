import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { monitorPictures } from './picture'
import { ProgramTiming } from './timing'
import { audioPulse, measureSync, videoPulse } from './sync'
import { Engine, ingestAddress } from '../src/index'
import { freeTcpPort, freeUdpPort } from '../src/hub/ports'
import { ProgressParser } from '../src/supervisor/progress'
import { allRunning, audioTracksOf, binaries, Platform, programOf, sleep, tempDir, waitFor } from './harness'

/** A loopback transport-stream receiver. Inspect all packets and retain only short requested clips. */
export class TransportReceiver {
  readonly socket = createSocket('udp4')
  readonly timing = new ProgramTiming(PROGRAM.videoPid, PROGRAM.audioPid)
  bytes = 0
  invalid = 0
  breaks = 0
  maxGapMs = 0
  private lastAt = 0
  private readonly counters = new Map<number, number>()
  private capture?: Buffer[]
  private remaining = 0
  readonly packets = new Map<number, number>()

  async listen(): Promise<number> {
    this.socket.on('message', (payload) => this.receive(payload))
    this.socket.bind(0, '127.0.0.1')
    await once(this.socket, 'listening')
    this.socket.setRecvBufferSize(4 * 1024 * 1024)
    return this.socket.address().port
  }

  receive(data: Buffer, now = performance.now()): void {
    if (this.lastAt) this.maxGapMs = Math.max(this.maxGapMs, Math.round(now - this.lastAt))
    this.lastAt = now
    this.bytes += data.length
    if (this.capture && this.remaining >= data.length) {
      this.capture.push(data)
      this.remaining -= data.length
    }
    if (!data.length || data.length % 188 !== 0) {
      this.invalid++
      return
    }
    for (let at = 0; at < data.length; at += 188) {
      const pid = data.readUInt16BE(at + 1) & 0x1fff
      const flags = data[at + 3]!
      if (data[at] !== 0x47 || data[at + 1]! & 0x80 || !(flags & 0x30)) {
        this.invalid++
        continue
      }
      if (pid === 8191) continue
      this.timing.packet(data, at, pid)
      this.packets.set(pid, (this.packets.get(pid) ?? 0) + 1)
      const prev = this.counters.get(pid)
      // Adaptation-only packets repeat the previous value. A signalled discontinuity resets it.
      const reset = flags & 0x20 && data[at + 4]! > 0 && data[at + 5]! & 0x80
      const counter = flags & 15
      if (!reset && prev !== undefined && counter !== ((prev + (flags & 0x10 ? 1 : 0)) & 15)) this.breaks++
      this.counters.set(pid, counter)
    }
  }

  async saveClip(file: string): Promise<void> {
    this.capture = []
    this.remaining = 8 * 1024 * 1024
    await sleep(6500)
    const clip = Buffer.concat(this.capture)
    delete this.capture
    if (!clip.length) throw Error('No UDP media arrived')
    writeFileSync(file, clip)
  }

  close(): void {
    this.socket.close()
  }
}

export const MAIN = { colour: 'red', tone: 440, channel: 0 } as const
export const BACKUP = { colour: 'blue', tone: 1000, channel: 2 } as const
type Signal = typeof MAIN | typeof BACKUP

/** Motion plus a reference patch and an identifiable audio tone. Never open a capture device. */
function sendFeed(signal: Signal, url: string, profile: Profile) {
  const useTs = !url.startsWith('rtmp:')
  const { width, height, fps, kbps } = PROFILES[profile]
  const gop = Math.round(fps)
  const proc = spawn(
    binaries.ffmpeg!,
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-progress',
      'pipe:1',
      '-re',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=s=${width}x${height}:r=${gop * 1000}/1001,drawbox=x=0:y=0:w=160:h=90:color=${signal.colour}:t=fill,` +
        "drawbox=x=44:y=28:w=16:h=16:color=lime:t=fill:enable='lt(mod(t,1),0.5)'," +
        videoPulse,
      '-re',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${signal.tone}:sample_rate=48000,${audioPulse}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-g',
      String(gop),
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      `${profile === '360p' ? 900 : kbps}k`,
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-b:a',
      '128k',
      '-f',
      useTs ? 'mpegts' : 'flv',
      url
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  )
  // Independent source clocks help distinguish an encoder stall from a downstream failure.
  let advanced = performance.now()
  let outTimeMs = 0
  const progress = new ProgressParser(({ outTimeUs }) => {
    if (outTimeUs === null || outTimeUs / 1000 <= outTimeMs) return
    advanced = performance.now()
    outTimeMs = outTimeUs / 1000
  })
  proc.stdout.on('data', (data: Buffer) => progress.push(data))
  const exited = new Promise<void>((resolve) => {
    proc.once('error', () => resolve())
    proc.once('close', () => resolve())
  })
  return {
    pid: proc.pid,
    clock: () => ({
      outTimeMs: Math.round(outTimeMs),
      ageMs: Math.round(performance.now() - advanced),
      exit: proc.exitCode,
      stopped: proc.signalCode !== null
    }),
    stop: async () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      await exited
    }
  }
}

export const OUTPUTS = ['egress:rtmp', 'egress:srt', 'egress:udp']
export const PROGRAM = { serviceId: 7, pmtPid: 480, videoPid: 481, audioPid: 482 }
export const PROFILES = {
  '360p': { width: 640, height: 360, fps: 29.97, kbps: 1100, preset: 'ultrafast' },
  '720p': { width: 1280, height: 720, fps: 59.94, kbps: 4500, preset: 'veryfast' },
  '1080p': { width: 1920, height: 1080, fps: 59.94, kbps: 6500, preset: 'veryfast' }
} as const
export type Profile = keyof typeof PROFILES
export function labProfile(value: string): Profile {
  if (value === '360p' || value === '720p' || value === '1080p') return value
  throw new Error('Choose --profile 360p, 720p or 1080p.')
}

/** Real SRT main and RTMP standby, one encode, then SRT, RTMP and UDP to separate receiving paths. */
export async function contribution(
  switchAfterSec = 2,
  primary: 'srt' | 'udp' = 'srt',
  profile: Profile = '360p',
  verifyBackup = false,
  routeSrtOutput?: (receiverPort: number) => Promise<number>
) {
  const { width, height, fps, kbps, preset } = PROFILES[profile]
  const tmp = tempDir('contribution')
  const engine = new Engine({ stateDir: join(tmp.dir, 'state'), binaries })
  const udp = new TransportReceiver()
  const keys = { main: randomBytes(16).toString('hex'), backup: randomBytes(16).toString('hex') }
  let main: ReturnType<typeof sendFeed> | undefined
  let backup: ReturnType<typeof sendFeed> | undefined
  let receiver: Platform | undefined
  let monitors: ReturnType<typeof monitorPictures> | undefined
  const close = async () => {
    await monitors?.close()
    await Promise.all([main?.stop(), backup?.stop(), engine.shutdown()])
    await receiver?.down()
    udp.close()
    tmp.cleanup()
  }
  try {
    const udpPort = await udp.listen()
    const platform = (receiver = await Platform.start(tmp.dir))
    const srtPort = routeSrtOutput ? await routeSrtOutput(platform.srtPort) : platform.srtPort
    const mainPort = await freeUdpPort()
    const doc = {
      schemaVersion: 1,
      id: 'contribution',
      nodes: [
        {
          id: 'main',
          type: primary === 'udp' ? 'input.udp' : 'input.srtListen',
          config: {
            port: mainPort,
            exposure: 'local',
            ...(primary === 'srt' ? { streamKey: { $secret: 'main' } } : {})
          }
        },
        {
          id: 'backup',
          type: 'input.rtmpListen',
          config: { port: await freeTcpPort(), exposure: 'local', streamKey: { $secret: 'backup' } }
        },
        {
          id: 'take',
          type: 'switch.failover',
          config: {
            switchAfterSec,
            returnAfterSec: 4,
            verifyBackup,
            switchOnFaults: verifyBackup,
            faultAfterSec: 3
          }
        },
        {
          id: 'program',
          type: 'process.encode',
          config: {
            width,
            height,
            fps,
            videoBitrateKbps: kbps,
            preset,
            keyframeIntervalSec: 1
          }
        },
        { id: 'rtmp', type: 'output.rtmp', config: { url: platform.server() + '/rtmp' } },
        {
          id: 'srt',
          type: 'output.srt',
          config: { host: '127.0.0.1', port: srtPort, streamId: 'publish:live/srt', ...PROGRAM }
        },
        {
          id: 'udp',
          type: 'output.udp',
          config: { host: '127.0.0.1', port: udpPort, ...PROGRAM, audioLanguages: 'eng' }
        }
      ],
      edges: [
        { id: 'm', source: 'main', target: 'take', targetHandle: 'main' },
        { id: 'b', source: 'backup', target: 'take', targetHandle: 'backup' },
        { id: 'e', source: 'take', target: 'program' },
        ...['rtmp', 'srt', 'udp'].map((id) => ({ id, source: 'program', target: id }))
      ]
    }
    const applied = await engine.apply(doc, keys)
    if (!applied.ok) throw Error(applied.diagnostics.map((d) => d.code).join(', '))
    const address = (id: keyof typeof keys) => {
      const ingest = engine.getSnapshot().ingests.find((i) => i.nodeId === id)!
      const { server, streamKey } = ingestAddress(ingest, '127.0.0.1', keys[id])
      return streamKey ? server + '/' + streamKey : server
    }
    const startMain = () => {
      main = sendFeed(
        MAIN,
        primary === 'srt' ? address('main') : `udp://127.0.0.1:${mainPort}?pkt_size=1316`,
        profile
      )
    }
    startMain()
    await waitFor('primary ingest', () => engine.getSnapshot().nodes.main?.state === 'running')
    backup = sendFeed(BACKUP, address('backup'), profile)
    const bytes = async () => ({
      rtmp: await platform.bytes('rtmp'),
      srt: await platform.bytes('srt'),
      udp: udp.bytes
    })
    await waitFor(
      'picture and sound reaching all three transports',
      async () => {
        if (!allRunning(engine, ['encode:program', ...OUTPUTS])) return false
        const s = engine.getSnapshot()
        return (
          s.nodes.backup?.state === 'running' &&
          s.nodes.take?.selection?.backupReady === true &&
          s.nodes.take?.state === 'running' &&
          Object.values(await bytes()).every((n) => n > 0)
        )
      },
      45000
    )
    const pictures = (monitors = monitorPictures(platform, udp.socket))
    await pictures.expectPicture('red', 15000)
    await pictures.expectTone(MAIN.tone)
    const verify = async (signal: Signal, withSync = false) => {
      const frames = await pictures.expectPicture(signal.colour)
      const sound = await pictures.expectTone(signal.tone)
      const file = join(tmp.dir, 'sample.ts')
      const udpCheck = async () => {
        await udp.saveClip(file)
        const [tracks, program, sync] = await Promise.all([
          audioTracksOf(['-i', file]),
          programOf(file),
          withSync ? measureSync(binaries.ffmpeg!, ['-i', file]) : undefined
        ])
        return { tracks, program, sync }
      }
      const pathCheck = async (key: 'rtmp' | 'srt') => {
        const [picture, audio, sync] = await Promise.all([
          platform.probe(key),
          audioTracksOf(platform.reading(key)),
          withSync ? measureSync(binaries.ffmpeg!, platform.reading(key), true) : undefined
        ])
        const pixel = frames[key].pixel
        if (audio.length !== 1 || audio[0]!.hz !== signal.tone)
          throw new Error(`${key}: wrong reference tone`)
        return { picture, pixel, audio, sync }
      }
      const [rtmp, srt, ts] = await Promise.all([pathCheck('rtmp'), pathCheck('srt'), udpCheck()])
      for (const [key, received] of Object.entries({ rtmp, srt })) {
        const { picture, pixel } = received
        if (
          picture.video?.codec !== 'h264' ||
          picture.video.width !== width ||
          picture.video.height !== height ||
          picture.audio?.codec !== 'aac' ||
          picture.audio.sampleRate !== 48000
        )
          throw Error(`${key} picture or audio format changed: ${JSON.stringify(picture)}`)
        if (pixel[signal.channel] < 170 || pixel.some((v, i) => i !== signal.channel && v > 90))
          throw Error(`${key} did not carry ${signal.colour}: ${pixel.join(',')}`)
      }
      const { program, tracks } = ts
      if (
        program.videoPid !== PROGRAM.videoPid ||
        program.pcrPid !== PROGRAM.videoPid ||
        program.serviceId !== PROGRAM.serviceId ||
        program.pmtPid !== PROGRAM.pmtPid ||
        tracks.length !== 1 ||
        tracks[0]!.pid !== PROGRAM.audioPid ||
        tracks[0]!.language !== 'eng' ||
        tracks[0]!.hz !== signal.tone
      )
        throw Error('UDP program or sound changed: ' + JSON.stringify(ts))
      const after = await pictures.expectPicture(signal.colour, 1000)
      for (const id of ['rtmp', 'srt', 'udp'] as const) {
        if (after[id].since !== frames[id].since || after[id].decoded - frames[id].decoded < 100)
          throw new Error(`${id} did not sustain the ${signal.colour} picture throughout audio verification`)
        if (after[id].pulses - frames[id].pulses < 8) throw new Error(`${id} reference patch froze`)
        if (
          after[id].audio.since !== sound[id].audio.since ||
          after[id].audio.windows - sound[id].audio.windows < 8
        )
          throw new Error(`${id} lost the ${signal.tone} Hz tone during verification`)
      }
      return { rtmp, srt, udp: { ...ts, pixel: after.udp.pixel } }
    }
    return {
      engine,
      udp,
      platform,
      pictures,
      preflight: () => engine.preflight(doc, keys),
      bytes,
      close,
      verify,
      stateDir: join(tmp.dir, 'state'),
      publishers: () => [main?.pid, backup?.pid],
      sourceClocks: () => ({ main: main?.clock(), backup: backup?.clock() }),
      dropMain: () => main!.stop(),
      dropBackup: () => backup!.stop(),
      startMain
    }
  } catch (err) {
    await close()
    throw err
  }
}
