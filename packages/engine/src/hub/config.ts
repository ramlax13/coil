import { createHash } from 'node:crypto'
import type { HubPathPlan, IngestInfo } from '@coil/schema'
import { AUDIO_SAMPLE_RATE } from '@coil/blocks'
import type { HubEndpoints } from '../plan/resolve'

/** Chosen once per engine run: loopback ports for internal traffic and the credential workers use. */
export interface HubRuntime {
  ports: { rtsp: number; rtmp: number; srt: number; api: number }
  user: string
  pass: string
}

export interface HubSetupInput {
  paths: readonly HubPathPlan[]
  runtime: HubRuntime
  secrets: Readonly<Record<string, string>>
  /** Rendered fallback slate per stage path name. */
  slateFiles: Readonly<Record<string, string>>
}

/** Everything the hub manager needs: the MediaMTX config, split so the two halves can be applied separately. */
export interface HubSetup {
  /** Server-wide MediaMTX settings (listeners, auth). */
  global: Record<string, unknown>
  /** Per-path settings, keyed by path name. */
  paths: Record<string, Record<string, unknown>>
  apiPort: number
  /** How internal workers reach the hub. */
  endpoints: HubEndpoints
  ingests: IngestInfo[]
}

const ANY_ADDRESS = '0.0.0.0'
const LOOPBACK = '127.0.0.1'
const LOCAL_ONLY = [LOOPBACK, '::1']

// MediaMTX accepts this verifier for Basic, RTMP and SRT authentication. A generated
// config must not become a cleartext copy of the vault, including after a crash.
const verifier = (value: string) => 'sha256:' + createHash('sha256').update(value).digest('base64')

/**
 * The hub's fallback on a source path, used while no publisher is attached.
 * Sources are whatever the encoder sends; this just needs to be something an
 * encode stage can decode. H.264 + AAC is also what we require of ingests.
 */
const sourceFallbackTracks = (audioTracks: number) => [
  { codec: 'H264' },
  ...Array.from({ length: audioTracks }, () => ({
    codec: 'MPEG4Audio',
    sampleRate: AUDIO_SAMPLE_RATE,
    channelCount: 2
  }))
]

/**
 * Build the MediaMTX configuration for a plan. Pure.
 *
 * Security model (validated in the M0 spike):
 * - Only the paths the plan declares exist. There is no catch-all, so a publish to anything else is rejected.
 * - RTSP and the control API always listen on loopback. RTMP and SRT listen on loopback too unless an
 *   ingest block asks for LAN exposure.
 * - Internal workers use one generated credential that is only valid from loopback.
 * - Each ingest block gets its own credential that can publish to its own path and do nothing else.
 * - There is no anonymous access to anything.
 */
export function buildHubSetup(input: HubSetupInput): HubSetup {
  const { runtime, secrets } = input
  // One listener per protocol, shared by every ingest and every output that receivers call in to.
  // The compiler has already made sure they agree on port and exposure.
  const listener = (protocol: 'rtmp' | 'srt') => {
    const wanted =
      input.paths.find((p) => p.ingest?.protocol === protocol)?.ingest ??
      input.paths.flatMap((p) => p.serve ?? []).find((s) => s.protocol === protocol)
    return {
      host: wanted?.exposure === 'lan' ? ANY_ADDRESS : LOOPBACK,
      port: wanted?.port ?? runtime.ports[protocol]
    }
  }
  const rtmp = listener('rtmp')
  const srt = listener('srt')

  const users: Record<string, unknown>[] = []
  const ingests: IngestInfo[] = []
  const credential = (user: string, id: string) => {
    const key = secrets[id]
    if (!Object.hasOwn(secrets, id) || typeof key !== 'string' || !key)
      throw new Error(`Secret "${id}" was not provided`)
    if (user === 'any' || user === runtime.user) throw new Error('Reserved media hub user name')
    return { user, pass: verifier(key), ips: [] }
  }
  for (const p of input.paths) {
    if (!p.ingest) continue
    // `ips: []` means any address: the encoder may be another machine. The key is what guards it.
    users.push({
      ...credential(p.nodeId, p.ingest.key.$secret),
      permissions: [{ action: 'publish', path: p.name }]
    })
    ingests.push({
      nodeId: p.nodeId,
      protocol: p.ingest.protocol,
      exposure: p.ingest.exposure,
      port: p.ingest.port,
      path: p.name,
      user: p.nodeId
    })
  }
  // A receiver's credential reads one path and can do nothing else.
  for (const p of input.paths) {
    for (const s of p.serve ?? []) {
      users.push({ ...credential(s.nodeId, s.key.$secret), permissions: [{ action: 'read', path: p.name }] })
    }
  }
  users.push({
    user: runtime.user,
    pass: verifier(runtime.pass),
    ips: LOCAL_ONLY,
    permissions: [{ action: 'publish' }, { action: 'read' }, { action: 'api' }]
  })

  const paths: Record<string, Record<string, unknown>> = {}
  for (const p of input.paths) {
    if (!p.alwaysAvailable) {
      paths[p.name] = {}
      continue
    }
    const slate = input.slateFiles[p.name]
    paths[p.name] = slate
      ? { alwaysAvailable: true, alwaysAvailableFile: slate }
      : { alwaysAvailable: true, alwaysAvailableTracks: sourceFallbackTracks(p.audioTracks ?? 1) }
  }

  return {
    global: {
      logLevel: 'info',
      logDestinations: ['stdout'],
      api: true,
      apiAddress: `${LOOPBACK}:${runtime.ports.api}`,
      metrics: false,
      pprof: false,
      playback: false,
      hls: false,
      webrtc: false,
      moq: false,
      rtsp: true,
      // TCP only: no UDP RTP/RTCP ports are opened.
      rtspTransports: ['tcp'],
      rtspEncryption: 'no',
      rtspAddress: `${LOOPBACK}:${runtime.ports.rtsp}`,
      rtmp: true,
      rtmpEncryption: 'no',
      rtmpAddress: `${rtmp.host}:${rtmp.port}`,
      srt: true,
      srtAddress: `${srt.host}:${srt.port}`,
      authMethod: 'internal',
      authInternalUsers: users
    },
    paths,
    apiPort: runtime.ports.api,
    endpoints: {
      ports: { rtsp: runtime.ports.rtsp, rtmp: rtmp.port, srt: srt.port },
      user: runtime.user,
      pass: runtime.pass
    },
    ingests
  }
}

/** Identity of the externally visible listeners. If this changes, RTMP/SRT clients are reconnected. */
export const listenerKeyOf = (setup: HubSetup): string =>
  JSON.stringify([setup.global.rtmpAddress, setup.global.srtAddress])

/** What a receiver is given to call in to a listener output: one SRT address, key included. */
export const listenerAddress = (
  serve: { nodeId: string; port: number },
  path: string,
  host: string,
  key: string
): string => `srt://${host}:${serve.port}?streamid=read:${path}:${serve.nodeId}:${encodeURIComponent(key)}`

/** What an encoder operator types in, minus the key. OBS: "Server" and "Stream Key". */
export function ingestAddress(
  info: IngestInfo,
  host: string,
  key: string
): { server: string; streamKey: string } {
  if (info.protocol === 'rtmp') {
    const slash = info.path.lastIndexOf('/')
    return {
      server: `rtmp://${host}:${info.port}/${info.path.slice(0, slash)}`,
      streamKey: `${info.path.slice(slash + 1)}?user=${info.user}&pass=${encodeURIComponent(key)}`
    }
  }
  return {
    server: `srt://${host}:${info.port}?streamid=publish:${info.path}:${info.user}:${encodeURIComponent(key)}`,
    streamKey: ''
  }
}
