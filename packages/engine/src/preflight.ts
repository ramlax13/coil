import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { deviceFieldsOf, getBlock, pathFieldsOf, udpInput } from '@coil/blocks'
import { SecretRefSchema } from '@coil/schema'
import type { CaptureDevices, Diagnostic, PipelineDoc, RunPlan } from '@coil/schema'
import type { BinaryPaths } from './binaries'
import { listCaptureDevices } from './devices'
import { isTcpPortFree, isUdpPortFree } from './hub/ports'
import { secretsUsedByPlan } from './plan/resolve'

export interface FfmpegInfo {
  version: string
  major: number
  enhancedRtmp: boolean
  encoders: Set<string>
  protocols: Set<string>
  filters: Set<string>
  /** Capture methods (`dshow`, `gdigrab`, `v4l2`, …). */
  devices: Set<string>
}

/** Oldest ffmpeg major version the generated commands are tested with. Do not lower it without a full run. */
export const MIN_FFMPEG_MAJOR = 8

const run = (cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 15_000, maxBuffer: 8 << 20 }, (err, stdout) =>
      err ? reject(new Error(err.message)) : resolve(stdout)
    )
  })

export function parseFfmpegVersion(out: string): { version: string; major: number } | undefined {
  const m = /ffmpeg version (\S+)/.exec(out)
  if (!m) return undefined
  // "8.0-full_build", "n7.1", "7.0.2-0ubuntu1"; git builds ("N-112345-g…") have no release number.
  const major = /^n?(\d+)(?:\.|-|$)/.exec(m[1]!)
  return { version: m[1]!, major: major ? Number(major[1]) : Number.POSITIVE_INFINITY }
}

/** Names from `ffmpeg -encoders`: ` V....D libx264   libx264 H.264 …`. */
export function parseEncoders(out: string): Set<string> {
  const names = new Set<string>()
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s[VAS][A-Z.]{5}\s+([A-Za-z0-9_]+)\s/.exec(line)
    if (m) names.add(m[1]!)
  }
  return names
}

/** Names from `ffmpeg -protocols` (both the input and output lists). */
export function parseProtocols(out: string): Set<string> {
  const names = new Set<string>()
  for (const line of out.split(/\r?\n/)) {
    const name = line.trim()
    if (/^[a-z0-9]+$/.test(name)) names.add(name)
  }
  return names
}

/** Names from `ffmpeg -filters`: ` T. drawtext   V->V   Draw text…` (two or three flag columns by version). */
export function parseFilters(out: string): Set<string> {
  const names = new Set<string>()
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s[A-Z.]{2,3}\s+([A-Za-z0-9_]+)\s+[AVN|]+->[AVN|]+\s/.exec(line)
    if (m) names.add(m[1]!)
  }
  return names
}

/** Names from `ffmpeg -devices`: ` D  dshow           DirectShow capture`. Only those that can be read from. */
export function parseDevices(out: string): Set<string> {
  const names = new Set<string>()
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s(D[E.\s])\s+([A-Za-z0-9_,]+)\s/.exec(line)
    if (m) for (const name of m[2]!.split(',')) names.add(name)
  }
  return names
}

const probes = new Map<string, Promise<FfmpegInfo>>()

export function probeFfmpeg(ffmpeg: string): Promise<FfmpegInfo> {
  let probe = probes.get(ffmpeg)
  if (!probe) {
    probe = (async () => {
      const version = parseFfmpegVersion(await run(ffmpeg, ['-hide_banner', '-version']))
      if (!version) throw new Error('not an ffmpeg executable')
      const [encoders, protocols, filters, devices, rtmp] = await Promise.all([
        run(ffmpeg, ['-hide_banner', '-encoders']),
        run(ffmpeg, ['-hide_banner', '-protocols']),
        run(ffmpeg, ['-hide_banner', '-filters']),
        run(ffmpeg, ['-hide_banner', '-devices']),
        run(ffmpeg, ['-hide_banner', '-h', 'protocol=rtmp']).catch(() => '')
      ])
      return {
        ...version,
        enhancedRtmp: rtmp.includes('-rtmp_enhanced_codecs'),
        encoders: parseEncoders(encoders),
        protocols: parseProtocols(protocols),
        filters: parseFilters(filters),
        devices: parseDevices(devices)
      }
    })()
    probes.set(ffmpeg, probe)
    probe.catch(() => probes.delete(ffmpeg))
  }
  return probe
}

const working = new Set<string>()

/**
 * Encode a few frames with a hardware encoder. Being compiled into ffmpeg says nothing about
 * whether this computer has the GPU and driver for it, and the failure otherwise shows up as an
 * encoder that restarts forever. Returns why it failed, or null if it works.
 */
export function probeHardwareEncoder(ffmpeg: string, encoder: string): Promise<string | null> {
  const key = `${ffmpeg}\n${encoder}`
  if (working.has(key)) return Promise.resolve(null)
  const args = [
    ...['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30'],
    ...['-frames:v', '5', '-pix_fmt', 'yuv420p', '-c:v', encoder, '-f', 'null', '-']
  ]
  return new Promise((resolve) => {
    execFile(ffmpeg, args, { windowsHide: true, timeout: 20_000 }, (err, _stdout, stderr) => {
      if (!err) {
        // Only success is remembered: a failure can be a driver that is busy right now.
        working.add(key)
        return resolve(null)
      }
      const lines = stderr
        .split(/\r?\n/)
        .map((l) => l.replace(/^\[[^\]]*\]\s*/, '').trim())
        .filter(
          (l) => l && !/^(Error while|Terminating|Task finished|Nothing was written|Could not open)/.test(l)
        )
      resolve(lines[0] ?? 'the encoder could not be started')
    })
  })
}

export interface PreflightContext {
  binaries: BinaryPaths
  secrets: Readonly<Record<string, string>>
  /** Listener ports our own running hub already holds; those are not "in use by something else". */
  heldPorts?: { rtmp?: number; srt?: number }
  /** Actual UDP bindings kept across a live edit. A held port on a different interface is distinct. */
  heldUdp?: ReadonlySet<string>
}

const err = (code: string, message: string, nodeId?: string, field?: string): Diagnostic => ({
  severity: 'error',
  code,
  message,
  ...(nodeId ? { nodeId } : {}),
  ...(field ? { field } : {})
})

interface DatagramPort {
  host: string
  port: number
}

const overlaps = (a: DatagramPort, b: DatagramPort) =>
  a.port === b.port && (a.host === b.host || a.host === '0.0.0.0' || b.host === '0.0.0.0')
export function udpBinding(node: PipelineDoc['nodes'][number]): DatagramPort | undefined {
  if (node.type !== 'input.udp') return undefined
  const parsed = udpInput.config.safeParse(node.config)
  if (!parsed.success || parsed.data.multicastGroup) return undefined // Multicast receivers can share a port.
  const { port, interfaceAddress, exposure } = parsed.data
  return { port, host: interfaceAddress ?? (exposure === 'local' ? '127.0.0.1' : '0.0.0.0') }
}

/** Check what each worker says it needs of ffmpeg (`WorkerPlan.needs`) against this build and this computer. */
async function checkNeeds(plan: RunPlan, ffmpeg: string, info: FfmpegInfo): Promise<Diagnostic[]> {
  const out: Diagnostic[] = []
  const seen = new Set<string>()
  for (const w of plan.workers) {
    // The last block of a worker is the one the user would change: the encoder, not its filters.
    const nodeId = w.nodeIds.at(-1)
    if (!info.enhancedRtmp && w.argv.includes('-rtmp_enhanced_codecs'))
      out.push(
        err(
          'preflight.enhancedRtmp',
          'This stream needs enhanced RTMP for HEVC or multiple audio tracks. Install an FFmpeg build with rtmp_enhanced_codecs.',
          nodeId
        )
      )
    for (const need of w.needs ?? []) {
      const colon = need.indexOf(':')
      const kind = need.slice(0, colon)
      const name = need.slice(colon + 1)
      const key = `${need}\n${nodeId}`
      if (seen.has(key)) continue
      seen.add(key)
      if (kind === 'encoder' && !info.encoders.has(name)) {
        out.push(
          err(
            'preflight.encoderMissing',
            `This ffmpeg build has no ${name} encoder, which ${w.label} needs`,
            nodeId
          )
        )
      } else if (kind === 'filter' && !info.filters.has(name)) {
        out.push(
          err(
            'preflight.filterMissing',
            `This ffmpeg build has no ${name} filter, which ${w.label} needs`,
            nodeId
          )
        )
      } else if (kind === 'protocol' && !info.protocols.has(name)) {
        out.push(
          err(
            'preflight.protocolMissing',
            `This ffmpeg build has no ${name.toUpperCase()} support, which ${w.label} needs`,
            nodeId
          )
        )
      } else if (kind === 'device' && !info.devices.has(name)) {
        out.push(
          err(
            'preflight.captureUnavailable',
            `${w.label} needs ffmpeg's ${name} capture, which this computer's ffmpeg does not have. Camera and screen capture work on Windows only for now.`,
            nodeId
          )
        )
      } else if (kind === 'hardware') {
        const why = info.encoders.has(name)
          ? await probeHardwareEncoder(ffmpeg, name)
          : 'this ffmpeg build does not include it'
        if (why !== null) {
          out.push(
            err(
              'preflight.hardwareUnavailable',
              `The GPU encoder ${name} does not work on this computer (${why}). Set "Encode with" to Software, or check the graphics driver.`,
              nodeId,
              'hardware'
            )
          )
        }
      }
    }
  }
  return out
}

/**
 * Everything we can check before starting that would otherwise surface as a
 * confusing failure a few seconds in: missing or unsuitable binaries, missing
 * secrets, unreadable inputs, unwritable folders, ports already taken.
 */
export async function preflight(
  doc: PipelineDoc,
  plan: RunPlan,
  ctx: PreflightContext
): Promise<Diagnostic[]> {
  const out: Diagnostic[] = []
  const active = new Set([...plan.workers.flatMap((w) => w.nodeIds), ...plan.hubPaths.map((p) => p.nodeId)])
  const activeNodes = doc.nodes.filter((n) => active.has(n.id))

  if (!ctx.binaries.mediamtx) {
    out.push(
      err(
        'preflight.hubMissing',
        'MediaMTX was not found. Run `npm run fetch-binaries`, or set COIL_MEDIAMTX.'
      )
    )
  }
  if (!ctx.binaries.ffmpeg) {
    out.push(err('preflight.ffmpegMissing', 'ffmpeg was not found on PATH. Install it, or set COIL_FFMPEG.'))
  } else {
    try {
      const info = await probeFfmpeg(ctx.binaries.ffmpeg)
      if (info.major < MIN_FFMPEG_MAJOR) {
        out.push(
          err(
            'preflight.ffmpegTooOld',
            `ffmpeg ${info.version} is too old; version ${MIN_FFMPEG_MAJOR} or newer is required`
          )
        )
      }
      out.push(...(await checkNeeds(plan, ctx.binaries.ffmpeg, info)))
    } catch (e) {
      out.push(
        err(
          'preflight.ffmpegBroken',
          `ffmpeg could not be run: ${e instanceof Error ? e.message : String(e)}`
        )
      )
    }
  }

  for (const [id, nodeIds] of secretsUsedByPlan(plan)) {
    const value = ctx.secrets[id]
    if (!Object.hasOwn(ctx.secrets, id) || typeof value !== 'string' || value === '') {
      for (const nodeId of nodeIds)
        out.push(err('preflight.secretMissing', `No value has been set for secret "${id}"`, nodeId))
    } else if (/[\r\n\0]/.test(value) || Buffer.from(value).toString() !== value) {
      for (const nodeId of nodeIds)
        out.push(err('preflight.secretInvalid', 'Enter a single line with no invalid characters.', nodeId))
    }
  }

  for (const node of activeNodes) {
    if (node.type !== 'input.srtCaller' && node.type !== 'output.srt') continue
    const streamId = node.config.streamId
    if (typeof streamId === 'string' && (Buffer.byteLength(streamId) > 512 || /[\r\n\0]/.test(streamId)))
      out.push(
        err(
          'preflight.streamId',
          'Use one line of at most 512 UTF-8 bytes for the SRT stream ID.',
          node.id,
          'streamId'
        )
      )
    const ref = SecretRefSchema.safeParse(node.config.passphrase)
    if (!ref.success) continue
    const value = ctx.secrets[ref.data.$secret]
    if (typeof value !== 'string' || !value) continue
    const bytes = Buffer.byteLength(value)
    if (bytes < 10 || bytes > 80)
      out.push(
        err(
          'preflight.srtPassphrase',
          'Use an SRT passphrase of 10 to 80 UTF-8 bytes.',
          node.id,
          'passphrase'
        )
      )
  }

  // Every file a block reads must be readable and every folder it writes must be writable. Which
  // fields those are comes from the block's own schema, so a new block needs no code here.
  for (const node of activeNodes) {
    const block = getBlock(node.type)
    if (!block) continue
    for (const { key, kind } of pathFieldsOf(block.config)) {
      const path = node.config[key]
      if (typeof path !== 'string' || path === '') continue
      try {
        if (kind === 'file') {
          if (!(await stat(path)).isFile()) throw new Error('not a file')
          await access(path, constants.R_OK)
        } else {
          if (!(await stat(path)).isDirectory()) throw new Error('not a directory')
          await access(path, constants.W_OK)
        }
      } catch {
        out.push(
          kind === 'file'
            ? err('preflight.fileMissing', `File not found or not readable: ${path}`, node.id, key)
            : err('preflight.dirUnusable', `Folder does not exist or is not writable: ${path}`, node.id, key)
        )
      }
    }
  }

  // A capture input names a device on this computer. One that is not there (unplugged, renamed, a
  // pipeline brought from another machine) would only fail and retry, so say so before starting.
  let devices: CaptureDevices | undefined
  for (const node of activeNodes) {
    const block = getBlock(node.type)
    if (!block) continue
    for (const { key, kind } of deviceFieldsOf(block.config)) {
      const name = node.config[key]
      if (typeof name !== 'string' || name.trim() === '') continue
      devices ??= await listCaptureDevices(ctx.binaries.ffmpeg)
      // Where capture is not supported at all, the missing capture method is the message to give.
      if (!devices.supported || devices[kind].includes(name.trim())) continue
      const what = kind === 'video' ? 'camera or capture device' : 'audio input'
      const found = devices[kind].length > 0 ? ` Found: ${devices[kind].join(', ')}.` : ` None were found.`
      out.push(
        err(
          'preflight.deviceNotFound',
          `No ${what} called "${name.trim()}" is connected to this computer.${found}`,
          node.id,
          key
        )
      )
    }
  }

  const checked = new Set<string>()
  const listeners = plan.hubPaths.flatMap((p) => [
    ...(p.ingest ? [{ nodeId: p.nodeId, path: p.name, mode: 'publish', ...p.ingest }] : []),
    ...(p.serve ?? []).map((s) => ({ ...s, path: p.name, mode: 'read' }))
  ])
  for (const ingest of listeners) {
    if (ingest.protocol === 'srt') {
      const key = ctx.secrets[ingest.key.$secret]
      if (
        typeof key === 'string' &&
        (key.includes(':') ||
          Buffer.byteLength(`${ingest.mode}:${ingest.path}:${ingest.nodeId}:${key}`) > 512)
      ) {
        out.push(
          err(
            'preflight.srtKey',
            'Use a key without a colon that fits the 512-byte SRT stream ID.',
            ingest.nodeId,
            'streamKey'
          )
        )
      }
    }
    if (checked.has(ingest.protocol)) continue
    checked.add(ingest.protocol)
    if (ctx.heldPorts?.[ingest.protocol] === ingest.port) continue
    const host = ingest.exposure === 'lan' ? '0.0.0.0' : '127.0.0.1'
    const free =
      ingest.protocol === 'rtmp'
        ? await isTcpPortFree(ingest.port, host)
        : await isUdpPortFree(ingest.port, host)
    if (!free) {
      out.push(
        err(
          'preflight.portInUse',
          `Port ${ingest.port} is already in use by another program`,
          ingest.nodeId,
          'port'
        )
      )
    }
  }
  // SRT is a UDP listener, too. Check the plan as well as the OS: two new sockets will
  // each look free in isolation. Preserve valid unicast uses on separate interfaces.
  const bound: DatagramPort[] = listeners
    .filter((s) => s.protocol === 'srt')
    .map((s) => ({
      host: s.exposure === 'lan' ? '0.0.0.0' : '127.0.0.1',
      port: s.port
    }))
  for (const node of activeNodes) {
    const binding = udpBinding(node)
    if (!binding) continue
    const { host, port } = binding
    if (bound.some((other) => overlaps(binding, other))) {
      out.push(
        err(
          'preflight.udpConflict',
          `Another UDP or SRT input or listener uses port ${port} on this interface.`,
          node.id,
          'port'
        )
      )
    } else if (!ctx.heldUdp?.has(`${host}:${port}`) && !(await isUdpPortFree(port, host))) {
      out.push(
        err(
          'preflight.portInUse',
          `Cannot bind UDP port ${port} on ${host}. Check the interface and other programs.`,
          node.id,
          'port'
        )
      )
    }
    bound.push(binding)
  }
  return out
}
