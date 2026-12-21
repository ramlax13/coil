import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineSnapshot, WorkerSnapshot } from '@coil/schema'
import { Engine, resolveBinaries } from '../src/index'
import { freeTcpPort, freeUdpPort } from '../src/hub/ports'
import { identifyTone } from './tone'

/**
 * Integration harness: a real engine (real MediaMTX, real ffmpeg) streaming to
 * a second MediaMTX that stands in for a platform such as Twitch.
 */

export const binaries = resolveBinaries()
if (!binaries.ffmpeg) throw new Error('integration tests need ffmpeg on PATH')
if (!binaries.mediamtx) throw new Error('integration tests need MediaMTX: run `npm run fetch-binaries`')
const FFMPEG = binaries.ffmpeg
const MEDIAMTX = binaries.mediamtx
const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/i, (_m, ext: string | undefined) => 'ffprobe' + (ext ?? ''))

/** Ask an RTMP server for H.265 too: without it, a server holding an H.265 stream sends sound only. */
const ENHANCED_RTMP = ['-rtmp_enhanced_codecs', 'hvc1']

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Temp dirs live outside the repo so nothing here is touched by a sync client. */
export function tempDir(label: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `coil-it-${label}-`))
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {
        // A log file may still be held for a moment on Windows; leaving a temp dir behind is harmless.
      }
    }
  }
}

/** Poll until `fn` returns something truthy; fail with `what` if it never does. Returns how long it took. */
export async function waitFor<T>(
  what: string,
  fn: () => T | Promise<T>,
  timeoutMs = 30_000,
  everyMs = 100
): Promise<number> {
  const started = Date.now()
  for (;;) {
    if (await fn()) return Date.now() - started
    if (Date.now() - started > timeoutMs)
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await sleep(everyMs)
  }
}

const exec = (
  cmd: string,
  args: string[],
  timeout = 30_000,
  cwd?: string
): Promise<{ stdout: string; stderr: string; code: number }> =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, cwd, timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
      resolve({ stdout, stderr, code: err ? 1 : 0 })
    )
  })

/** A short H.264 + AAC clip, 640x360 at 30 fps: what a file input would be given. */
export async function makeClip(dir: string, seconds = 6, cbrKbps?: number): Promise<string> {
  const file = join(dir, 'clip.mp4')
  const rate = `${cbrKbps}k`
  const r = await exec(FFMPEG, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=640x360:rate=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    String(seconds),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    ...(cbrKbps ? ['-b:v', rate, '-maxrate', rate, '-bufsize', rate, '-x264-params', 'nal-hrd=cbr'] : []),
    '-g',
    '30',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-ac',
    '2',
    file
  ])
  if (r.code !== 0) throw new Error(`could not create test clip: ${r.stderr}`)
  return file
}

/** Tone and language of each audio track in a clip from `makeTrackClip`, in order. */
export const CLIP_TRACKS = [
  { language: 'eng', hz: 440 },
  { language: 'spa', hz: 880 },
  { language: 'fra', hz: 1320 }
] as const

/**
 * A clip with three audio tracks, each a different tone and labelled with a different language,
 * so a test can tell which track ended up where. MKV: it keeps the labels and the codec headers.
 * Long enough that it does not loop during a test: the splice at a loop is audible, and measurable.
 */
export async function makeTrackClip(dir: string, seconds = 120): Promise<string> {
  const file = join(dir, 'tracks.mkv')
  const r = await exec(FFMPEG, [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30'],
    ...CLIP_TRACKS.flatMap((t) => ['-f', 'lavfi', '-i', `sine=frequency=${t.hz}:sample_rate=48000`]),
    ...['-t', String(seconds), '-map', '0:v', ...CLIP_TRACKS.flatMap((_, i) => ['-map', `${i + 1}:a`])],
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-bf', '2'],
    ...['-c:a', 'aac', '-b:a', '96k', '-ac', '2'],
    ...CLIP_TRACKS.flatMap((t, i) => [`-metadata:s:a:${i}`, `language=${t.language}`]),
    file
  ])
  if (r.code !== 0) throw new Error(`could not create test clip: ${r.stderr}`)
  return file
}

export interface AudioTrack {
  /** Which of the known tones this track carries, or NaN if it is none of them. */
  hz: number
  language?: string
  /** MPEG-TS PID, where the container has one. */
  pid?: number
}

/**
 * The audio tracks of a file or a live stream, in order, with what each one sounds like.
 * `input` is ffmpeg input arguments ending in the address.
 */
export async function audioTracksOf(input: string[], cwd?: string): Promise<AudioTrack[]> {
  const probed = await exec(
    FFPROBE,
    [
      ...['-v', 'error'],
      ...['-select_streams', 'a', '-show_entries', 'stream=id:stream_tags=language', '-of', 'json'],
      ...input
    ],
    30_000,
    cwd
  )
  if (probed.code) throw new Error('Audio probe failed or timed out: ' + probed.stderr.slice(-1200))
  const streams =
    (JSON.parse(probed.stdout || '{}') as { streams?: { id?: string; tags?: { language?: string } }[] })
      .streams ?? []
  const tracks: AudioTrack[] = []
  for (const [i, s] of streams.entries()) {
    // Decode real samples. Live playlists can have a nonzero timestamp and FFmpeg's internal
    // filter names vary across versions. Neither should influence which tone we hear.
    const pcm = await new Promise<Buffer>((resolve, reject) => {
      execFile(
        FFMPEG,
        [
          '-hide_banner',
          '-nostdin',
          '-loglevel',
          'error',
          ...input,
          '-map',
          `0:a:${i}`,
          '-af',
          'aresample=8000,asetpts=N/SR/TB',
          '-ac',
          '1',
          '-t',
          '4',
          '-f',
          's16le',
          'pipe:1'
        ],
        { encoding: 'buffer', cwd, windowsHide: true, timeout: 30_000, maxBuffer: 1 << 20 },
        (err, stdout, stderr) => {
          if (err)
            reject(
              new Error(
                `Audio decode of track ${i + 1} failed or timed out: ${stderr.toString().slice(-1200)}`
              )
            )
          else resolve(stdout)
        }
      )
    })
    // Ignore the first second of decoder startup, as in the original reference measurement.
    const hz = identifyTone(pcm.subarray(16_000))
    if (!Number.isFinite(hz))
      throw new Error(`Track ${i + 1}: no distinct reference tone in ${pcm.length / 2} samples`)
    tracks.push({
      hz,
      ...(s.tags?.language ? { language: s.tags.language } : {}),
      ...(s.id ? { pid: Number(s.id) } : {})
    })
  }
  return tracks
}

/**
 * Copy a live HLS folder once it lists `segments` segments, and return the copy's playlist, marked as
 * finished. Reading the live one is a race on Windows: an open can be refused while ffmpeg puts a new
 * playlist in place, and a reader that has it open keeps ffmpeg from replacing it.
 */
export async function copyOfHls(dir: string, to: string, segments = 3): Promise<string> {
  const copy = join(to, 'playlist.m3u8')
  mkdirSync(to, { recursive: true })
  await waitFor(`${segments} HLS segments in ${dir}`, () => {
    try {
      const playlist = readFileSync(join(dir, 'playlist.m3u8'), 'utf8')
      const names = playlist.split(/\r?\n/).filter((line) => line.endsWith('.ts'))
      if (names.length < segments) return false
      for (const name of names) copyFileSync(join(dir, name), join(to, name))
      writeFileSync(copy, `${playlist.trimEnd()}\n#EXT-X-ENDLIST\n`)
      return true
    } catch {
      return false // Not there yet, being replaced, or a segment rotated away: look again.
    }
  })
  return copy
}

/** The program table of an MPEG-TS file: the identifiers a broadcast receiver goes by. */
export async function programOf(file: string): Promise<{
  serviceId?: number
  pmtPid?: number
  pcrPid?: number
  videoPid?: number
  serviceName?: string
  serviceProvider?: string
}> {
  const r = await exec(FFPROBE, [
    ...['-v', 'error', '-show_entries'],
    'program=program_id,pmt_pid,pcr_pid:program_tags=service_name,service_provider:stream=id,codec_type',
    ...['-of', 'json', file]
  ])
  const program = (
    JSON.parse(r.stdout || '{}') as {
      programs?: {
        program_id?: number
        pmt_pid?: number
        pcr_pid?: number
        tags?: { service_name?: string; service_provider?: string }
        streams?: { id?: string; codec_type?: string }[]
      }[]
    }
  ).programs?.[0]
  const video = program?.streams?.find((s) => s.codec_type === 'video')
  return {
    ...(program?.program_id !== undefined ? { serviceId: program.program_id } : {}),
    ...(program?.pmt_pid !== undefined ? { pmtPid: program.pmt_pid } : {}),
    ...(program?.pcr_pid !== undefined ? { pcrPid: program.pcr_pid } : {}),
    ...(video?.id ? { videoPid: Number(video.id) } : {}),
    ...(program?.tags?.service_name ? { serviceName: program.tags.service_name } : {}),
    ...(program?.tags?.service_provider ? { serviceProvider: program.tags.service_provider } : {})
  }
}

export interface StreamInfo {
  video?: { codec: string; width: number; height: number }
  audio?: { codec: string; sampleRate: number }
}

/** A second MediaMTX playing the part of a streaming platform's ingest server. */
export class Platform {
  private proc: ChildProcess | null = null
  private constructor(
    private readonly configPath: string,
    private readonly cwd: string,
    readonly rtmpPort: number,
    readonly rtspPort: number,
    readonly srtPort: number,
    private readonly apiPort: number
  ) {}

  static async start(dir: string, name = 'platform'): Promise<Platform> {
    const [rtmp, rtsp, api, srt] = await Promise.all([
      freeTcpPort(),
      freeTcpPort(),
      freeTcpPort(),
      freeUdpPort()
    ])
    const cwd = join(dir, name)
    mkdirSync(cwd, { recursive: true })
    const configPath = join(cwd, 'mediamtx.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        logLevel: 'warn',
        api: true,
        apiAddress: `127.0.0.1:${api}`,
        metrics: false,
        pprof: false,
        playback: false,
        hls: false,
        webrtc: false,
        moq: false,
        rtsp: true,
        rtspTransports: ['tcp'],
        rtspEncryption: 'no',
        rtspAddress: `127.0.0.1:${rtsp}`,
        rtmp: true,
        rtmpEncryption: 'no',
        rtmpAddress: `127.0.0.1:${rtmp}`,
        srt: true,
        srtAddress: `127.0.0.1:${srt}`,
        authInternalUsers: [
          {
            user: 'any',
            pass: '',
            ips: ['127.0.0.1', '::1'],
            permissions: [{ action: 'publish' }, { action: 'read' }, { action: 'api' }]
          }
        ],
        paths: { all_others: {} }
      })
    )
    const platform = new Platform(configPath, cwd, rtmp, rtsp, srt, api)
    await platform.up()
    return platform
  }

  /** Start (or restart) the server on the same ports. */
  async up(): Promise<void> {
    if (this.proc) return
    const proc = (this.proc = spawn(MEDIAMTX, [this.configPath], {
      cwd: this.cwd,
      stdio: 'ignore',
      windowsHide: true
    }))
    let failed = false
    proc.once('error', () => {
      failed = true
    })
    try {
      await waitFor(
        'platform API',
        () => {
          if (failed || proc.exitCode !== null || proc.signalCode !== null)
            throw new Error('Receiving platform stopped during startup')
          return this.api('/v3/paths/list').then((r) => r !== undefined)
        },
        15_000
      )
    } catch (err) {
      await this.down()
      throw err
    }
  }

  get pid(): number | undefined {
    return this.proc?.pid
  }

  /** Kill the server: the destination has gone away. */
  async down(): Promise<void> {
    const proc = this.proc
    if (!proc) return
    this.proc = null
    if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return
    const exited = new Promise((resolve) => proc.once('close', resolve))
    proc.kill('SIGKILL')
    await exited
  }

  /** `rtmp://…/live` plus stream key, as a user would enter them. */
  server(): string {
    return `rtmp://127.0.0.1:${this.rtmpPort}/live`
  }

  private async api(path: string): Promise<Record<string, unknown> | undefined> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.apiPort}${path}`, {
        signal: AbortSignal.timeout(1500)
      })
      return res.ok ? ((await res.json()) as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }

  /** Is something currently publishing to `live/<key>`? */
  async receiving(key: string): Promise<boolean> {
    const path = await this.api(`/v3/paths/get/live/${key}`)
    return path?.online === true
  }

  /** Bytes received so far on `live/<key>`. */
  async bytes(key: string): Promise<number> {
    const path = await this.api(`/v3/paths/get/live/${key}`)
    return typeof path?.bytesReceived === 'number' ? path.bytesReceived : 0
  }

  /**
   * The average colour of a small square of the picture the platform is receiving, as [r, g, b].
   * Lets a test assert that something was really drawn there, not just that a process is running.
   */
  async colorAt(key: string, x: number, y: number, size = 8): Promise<[number, number, number]> {
    const raw = await new Promise<Buffer>((resolve) => {
      execFile(
        FFMPEG,
        [
          ...['-hide_banner', '-loglevel', 'error', '-rw_timeout', '10000000'],
          ...[...ENHANCED_RTMP, '-i', `rtmp://127.0.0.1:${this.rtmpPort}/live/${key}`, '-frames:v', '1'],
          ...['-vf', `crop=${size}:${size}:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
        ],
        { windowsHide: true, timeout: 30_000, encoding: 'buffer', maxBuffer: 16 << 20 },
        (_err, stdout) => resolve(stdout)
      )
    })
    const sum = [0, 0, 0]
    for (let i = 0; i + 2 < raw.length; i += 3) for (let c = 0; c < 3; c++) sum[c]! += raw[i + c]!
    const pixels = Math.max(1, Math.floor(raw.length / 3))
    return [sum[0]! / pixels, sum[1]! / pixels, sum[2]! / pixels].map(Math.round) as [number, number, number]
  }

  /** Save one frame of what the platform is receiving, for a person to look at. */
  async snapshot(key: string, file: string): Promise<void> {
    await exec(FFMPEG, [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-rw_timeout', '10000000'],
      ...[
        ...ENHANCED_RTMP,
        '-i',
        `rtmp://127.0.0.1:${this.rtmpPort}/live/${key}`,
        '-frames:v',
        '1',
        '-update',
        '1',
        file
      ]
    ])
  }

  /** ffmpeg input arguments for reading `live/<key>` with every track the platform holds. */
  reading(key: string): string[] {
    return [
      '-rw_timeout',
      '10000000',
      '-rtmp_enhanced_codecs',
      'hvc1,mp4a',
      '-i',
      `rtmp://127.0.0.1:${this.rtmpPort}/live/${key}`
    ]
  }

  /** What the platform is actually being sent, as a viewer's player would see it. */
  async probe(key: string): Promise<StreamInfo> {
    const r = await exec(FFPROBE, [
      '-v',
      'error',
      '-rw_timeout',
      '10000000',
      ...ENHANCED_RTMP,
      '-show_entries',
      'stream=codec_type,codec_name,width,height,sample_rate',
      '-of',
      'json',
      `rtmp://127.0.0.1:${this.rtmpPort}/live/${key}`
    ])
    const info: StreamInfo = {}
    const parsed = JSON.parse(r.stdout || '{}') as { streams?: Record<string, unknown>[] }
    for (const s of parsed.streams ?? []) {
      if (s.codec_type === 'video')
        info.video = { codec: String(s.codec_name), width: Number(s.width), height: Number(s.height) }
      if (s.codec_type === 'audio')
        info.audio = { codec: String(s.codec_name), sampleRate: Number(s.sample_rate) }
    }
    return info
  }
}

/** Something to stand in for OBS: publishes a test pattern over RTMP until stopped. */
export function publishTestPattern(
  url: string,
  size = '640x360',
  fps = 30,
  /** The picture, as an ffmpeg source: a test card, or `color=c=red` for one that is easy to recognise. */
  picture = 'testsrc2'
): { stop: () => Promise<void>; exited: () => boolean } {
  const proc = spawn(
    FFMPEG,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-re',
      '-f',
      'lavfi',
      '-i',
      `${picture}${picture.includes('=') ? ':' : '='}size=${size}:rate=${fps}`,
      '-re',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-g',
      String(fps * 2),
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      '1000k',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ac',
      '2',
      '-f',
      'flv',
      url
    ],
    { stdio: 'ignore', windowsHide: true }
  )
  let gone = false
  const exit = new Promise<void>((resolve) =>
    proc.once('exit', () => {
      gone = true
      resolve()
    })
  )
  return {
    exited: () => gone,
    stop: async () => {
      proc.kill('SIGKILL')
      await exit
    }
  }
}

export function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** An engine wired for tests: its own state dir, and a faster hub poll so readiness is noticed quickly. */
export function newEngine(stateDir: string): Engine {
  return new Engine({ stateDir, binaries, hubPollIntervalMs: 250 })
}

export const worker = (snapshot: EngineSnapshot, id: string): WorkerSnapshot => {
  const w = snapshot.workers.find((x) => x.id === id)
  if (!w)
    throw new Error(`no worker ${id} in snapshot (have: ${snapshot.workers.map((x) => x.id).join(', ')})`)
  return w
}

export const allRunning = (engine: Engine, ids: string[]): boolean => {
  const snapshot = engine.getSnapshot()
  return ids.every((id) => snapshot.workers.find((w) => w.id === id)?.state === 'running')
}

/**
 * A TCP relay that can be frozen: connections stay open but nothing is read
 * any more. This is what a hung ingest server or a black-holed network path
 * looks like to a sender, and unlike a closed connection it produces no error.
 */
export async function freezableProxy(
  targetPort: number
): Promise<{ port: number; freeze: () => void; restore: () => void; close: () => void }> {
  const pairs: { client: Socket; upstream: Socket }[] = []
  const disconnect = () => {
    for (const { client, upstream } of pairs.splice(0)) {
      client.destroy()
      upstream.destroy()
    }
  }
  let frozen = false
  const server = createServer((client) => {
    const upstream = connect(targetPort, '127.0.0.1')
    client.on('error', () => {})
    upstream.on('error', () => {})
    if (frozen) {
      client.pause()
    } else {
      client.pipe(upstream)
      upstream.pipe(client)
    }
    pairs.push({ client, upstream })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    freeze: () => {
      frozen = true
      for (const { client, upstream } of pairs) {
        client.unpipe(upstream)
        upstream.unpipe(client)
        client.pause()
      }
    },
    restore: () => {
      disconnect()
      frozen = false
    },
    close: () => {
      disconnect()
      server.close()
    }
  }
}

/** If `step` fails, print each worker's state and recent log lines first: the reason is almost always in there. */
export async function explainOnFailure<T>(engine: Engine, step: Promise<T>): Promise<T> {
  try {
    return await step
  } catch (err) {
    const snapshot = engine.getSnapshot()
    for (const w of [...(snapshot.hub ? [snapshot.hub] : []), ...snapshot.workers]) {
      console.log(
        `${w.id}: ${w.state}, restarts=${w.restarts}${w.waitingFor ? `, waiting for ${w.waitingFor}` : ''}`
      )
      for (const line of engine.logTail(w.id, 12)) console.log(`    ${line.line}`)
    }
    throw err
  }
}
