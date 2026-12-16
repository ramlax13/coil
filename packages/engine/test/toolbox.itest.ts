import { execFileSync } from 'node:child_process'
import { createReadStream, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ingestAddress } from '../src/hub/config'
import { freeTcpPort, freeUdpPort } from '../src/hub/ports'
import { ensureSlate } from '../src/hub/slate'
import type { Engine } from '../src/index'
import { probeHardwareEncoder } from '../src/preflight'
import {
  allRunning,
  binaries,
  explainOnFailure,
  makeClip,
  newEngine,
  Platform,
  publishTestPattern,
  tempDir,
  waitFor,
  worker
} from './harness'

const FFMPEG = binaries.ffmpeg!
const nvenc = (await probeHardwareEncoder(FFMPEG, 'h264_nvenc')) === null
const amf = (await probeHardwareEncoder(FFMPEG, 'h264_amf')) === null

const encoder = (config: Record<string, unknown> = {}) => ({
  width: 426,
  height: 240,
  videoBitrateKbps: 600,
  preset: 'ultrafast',
  keyframeIntervalSec: 1,
  ...config
})
const toPlatform = (platform: Platform, key: string) => ({
  url: platform.server(),
  streamKey: { $secret: key }
})

/**
 * The picture, sound, codec and protocol blocks, run for real. Unit tests pin
 * the commands; these prove ffmpeg and the hub accept them and that what
 * arrives at the "platform" is what was asked for.
 */
describe('toolbox blocks, end to end', () => {
  const tmp = tempDir('toolbox')
  let platform: Platform
  let engine: Engine
  let receiver: Engine
  let http: Server

  beforeAll(async () => {
    platform = await Platform.start(tmp.dir)
    engine = newEngine(join(tmp.dir, 'state'))
    receiver = newEngine(join(tmp.dir, 'state-receiver'))
  })
  afterAll(async () => {
    http?.close()
    await receiver.shutdown()
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('runs every picture and sound block inside one encoder process', async () => {
    const logo = join(tmp.dir, 'logo.png')
    execFileSync(FFMPEG, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=200x100',
      '-frames:v',
      '1',
      logo
    ])
    // An identity LUT with a space in its name: the awkward case for filter escaping.
    const lut = join(tmp.dir, 'identity look.cube')
    writeFileSync(lut, 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n')

    const chain: [string, string, Record<string, unknown>][] = [
      ['crop', 'filter.crop', { aspect: '1:1' }],
      ['flip', 'filter.rotate', { mode: 'hflip' }],
      ['deint', 'filter.deinterlace', {}],
      ['grade', 'filter.color', { brightness: 5, contrast: 110, saturation: 120 }],
      ['space', 'filter.colorSpace', { source: 'bt601', range: 'full' }],
      ['look', 'filter.lut', { path: lut }],
      ['logo', 'filter.image', { path: logo, position: 'top-left', widthPercent: 25, marginPercent: 0 }],
      ['title', 'filter.text', { text: "It's 100% [live], a:b; c\\d" }],
      ['clock', 'filter.clock', { format: 'date' }],
      ['level', 'filter.audioLevel', { gainDb: -3 }],
      ['loud', 'filter.loudness', { target: -16 }],
      ['delay', 'filter.audioDelay', { delayMs: 120 }],
      ['mono', 'filter.audioChannels', { mode: 'mono' }]
    ]
    const ids = ['bars', ...chain.map(([id]) => id), 'enc', 'out']
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-chain',
        nodes: [
          {
            id: 'bars',
            type: 'input.testPattern',
            config: { pattern: 'card', width: 640, height: 360, fps: 30 }
          },
          ...chain.map(([id, type, config]) => ({ id, type, config })),
          { id: 'enc', type: 'process.encode', config: encoder({ width: 640, height: 360, fps: 29.97 }) },
          { id: 'out', type: 'output.rtmp', config: toPlatform(platform, 'chain') }
        ],
        edges: ids.slice(1).map((id, i) => ({ id: `e${i}`, source: ids[i]!, target: id }))
      },
      { chain: 'chain' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)

    // Thirteen blocks, three processes: the source, one encoder for the whole chain, the output.
    expect(engine.getSnapshot().workers.map((w) => w.id)).toEqual(['source:bars', 'encode:enc', 'egress:out'])
    await explainOnFailure(
      engine,
      waitFor('the chain to be live', () => allRunning(engine, ['source:bars', 'encode:enc', 'egress:out']))
    )
    await waitFor('the chain at the platform', () => platform.receiving('chain'))
    expect(await platform.probe('chain')).toEqual({
      video: { codec: 'h264', width: 640, height: 360 },
      audio: { codec: 'aac', sampleRate: 48000 }
    })

    // The logo really is composited where it was placed: top-left is red, the bar on the other side is black.
    const [r, g, b] = await platform.colorAt('chain', 20, 20)
    expect(r, `logo colour ${r},${g},${b}`).toBeGreaterThan(180)
    expect(g + b).toBeLessThan(80)
    // Sampled bottom-right, clear of the clock (top-right), whose width changes with the time of day.
    const [r2, g2, b2] = await platform.colorAt('chain', 620, 330)
    expect(r2 + g2 + b2, 'pillarbox bar').toBeLessThan(60)
    await platform.snapshot('chain', join(tmp.dir, 'chain.png'))

    // Every block of the chain reports the health of the one process it runs in.
    const nodes = engine.getSnapshot().nodes
    for (const [id] of chain)
      expect(nodes[id], id).toMatchObject({ state: 'running', workerId: 'encode:enc' })
  })

  it('edits a picture block live by restarting only the encoder it runs in', async () => {
    const before = engine.getSnapshot()
    const pid = (id: string) => engine.getSnapshot().workers.find((w) => w.id === id)?.pid
    const pids = { source: pid('source:bars'), egress: pid('egress:out'), encode: pid('encode:enc') }
    const doc = {
      schemaVersion: 1,
      id: 'it-chain',
      nodes: [
        {
          id: 'bars',
          type: 'input.testPattern',
          config: { pattern: 'card', width: 640, height: 360, fps: 30 }
        },
        { id: 'title', type: 'filter.text', config: { text: 'Edited while live' } },
        { id: 'enc', type: 'process.encode', config: encoder({ width: 640, height: 360, fps: 29.97 }) },
        { id: 'out', type: 'output.rtmp', config: toPlatform(platform, 'chain') }
      ],
      edges: [
        { id: 'a', source: 'bars', target: 'title' },
        { id: 'b', source: 'title', target: 'enc' },
        { id: 'c', source: 'enc', target: 'out' }
      ]
    }
    const result = await engine.apply(doc, { chain: 'chain' })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.diff?.restart.map((w) => w.id)).toEqual(['encode:enc'])
    expect(result.diff?.unchanged.map((w) => w.id)).toEqual(['source:bars', 'egress:out'])
    await explainOnFailure(
      engine,
      waitFor('the encoder to be live again', () => allRunning(engine, ['encode:enc', 'egress:out']))
    )
    expect(pid('source:bars')).toBe(pids.source)
    expect(pid('egress:out')).toBe(pids.egress) // the destination never noticed
    expect(pid('encode:enc')).not.toBe(pids.encode)
    expect(before.status).toBe('running')
  })

  it('encodes H.265 and carries it through the hub to RTMP, with a matching fallback slate', async () => {
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-hevc',
        nodes: [
          { id: 'bars', type: 'input.testPattern', config: { width: 640, height: 360 } },
          { id: 'enc', type: 'process.encode', config: encoder({ videoCodec: 'hevc' }) },
          { id: 'out', type: 'output.rtmp', config: toPlatform(platform, 'hevc') }
        ],
        edges: [
          { id: 'a', source: 'bars', target: 'enc' },
          { id: 'b', source: 'enc', target: 'out' }
        ]
      },
      { hevc: 'hevc' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    expect(result.diagnostics.map((d) => d.code)).toEqual(['output.hevcOverRtmp'])
    await explainOnFailure(
      engine,
      waitFor('H.265 at the platform', () => platform.receiving('hevc'))
    )
    expect((await platform.probe('hevc')).video).toEqual({ codec: 'hevc', width: 426, height: 240 })

    // Kill the encoder: the output must stay connected, fed by the H.265 slate, and the encoder return.
    const egressPid = engine.getSnapshot().workers.find((w) => w.id === 'egress:out')?.pid
    const encodePid = engine.getSnapshot().workers.find((w) => w.id === 'encode:enc')?.pid
    process.kill(encodePid!, 'SIGKILL')
    await explainOnFailure(
      engine,
      waitFor('the encoder to come back', () => {
        const w = engine.getSnapshot().workers.find((x) => x.id === 'encode:enc')
        return w?.state === 'running' && w.pid !== encodePid
      })
    )
    const egress = engine.getSnapshot().workers.find((w) => w.id === 'egress:out')
    expect(egress).toMatchObject({ pid: egressPid, state: 'running' })
    expect((await platform.probe('hevc')).video).toEqual({ codec: 'hevc', width: 426, height: 240 })
  })

  it.skipIf(!nvenc)('encodes on an NVIDIA GPU when there is one', async () => {
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-nvenc',
        nodes: [
          { id: 'bars', type: 'input.testPattern', config: { width: 640, height: 360 } },
          {
            id: 'h264',
            type: 'process.encode',
            config: encoder({ width: 640, height: 360, hardware: 'nvidia' })
          },
          {
            id: 'h265',
            type: 'process.encode',
            config: encoder({ width: 640, height: 360, hardware: 'nvidia', videoCodec: 'hevc' })
          },
          { id: 'a', type: 'output.rtmp', config: toPlatform(platform, 'nv264') },
          { id: 'b', type: 'output.rtmp', config: toPlatform(platform, 'nv265') }
        ],
        edges: [
          { id: 'e1', source: 'bars', target: 'h264' },
          { id: 'e2', source: 'bars', target: 'h265' },
          { id: 'e3', source: 'h264', target: 'a' },
          { id: 'e4', source: 'h265', target: 'b' }
        ]
      },
      { nv264: 'nv264', nv265: 'nv265' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor(
        'both GPU encodes at the platform',
        async () => (await platform.receiving('nv264')) && (await platform.receiving('nv265'))
      )
    )
    expect((await platform.probe('nv264')).video).toEqual({ codec: 'h264', width: 640, height: 360 })
    expect((await platform.probe('nv265')).video).toEqual({ codec: 'hevc', width: 640, height: 360 })
  })

  it.skipIf(amf)(
    'refuses to start on a GPU encoder this computer does not have, and says what to do',
    async () => {
      const result = await engine.apply(
        {
          schemaVersion: 1,
          id: 'it-nogpu',
          nodes: [
            { id: 'bars', type: 'input.testPattern', config: {} },
            { id: 'enc', type: 'process.encode', config: encoder({ hardware: 'amd' }) },
            { id: 'out', type: 'output.rtmp', config: toPlatform(platform, 'nogpu') }
          ],
          edges: [
            { id: 'a', source: 'bars', target: 'enc' },
            { id: 'b', source: 'enc', target: 'out' }
          ]
        },
        { nogpu: 'nogpu' }
      )
      expect(result.ok).toBe(false)
      const problem = result.diagnostics.find((d) => d.code === 'preflight.hardwareUnavailable')
      expect(problem).toMatchObject({ severity: 'error', nodeId: 'enc', field: 'hardware' })
      expect(problem?.message).toMatch(/Set "Encode with" to Software/)
    }
  )

  it('converts between protocols: UDP out and in, RTSP out, and pulls over RTMP, RTSP and HTTP', async () => {
    // An MPEG-TS file, which like HLS can be read front to back without seeking.
    const clip = join(tmp.dir, 'clip.ts')
    execFileSync(FFMPEG, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      await makeClip(tmp.dir, 20),
      '-c',
      'copy',
      clip
    ])
    const udpPort = await freeUdpPort()
    http = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': statSync(clip).size })
      createReadStream(clip).pipe(res)
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const httpPort = (http.address() as AddressInfo).port

    const sent = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-protocols-out',
        nodes: [
          { id: 'bars', type: 'input.testPattern', config: { width: 640, height: 360 } },
          { id: 'enc', type: 'process.encode', config: encoder() },
          { id: 'udp', type: 'output.udp', config: { host: '127.0.0.1', port: udpPort } },
          {
            id: 'rtsp',
            type: 'output.rtsp',
            config: { url: `rtsp://127.0.0.1:${platform.rtspPort}/live/viartsp` }
          }
        ],
        edges: [
          { id: 'a', source: 'bars', target: 'enc' },
          { id: 'b', source: 'enc', target: 'udp' },
          { id: 'c', source: 'enc', target: 'rtsp' }
        ]
      },
      {}
    )
    expect(sent.ok, JSON.stringify(sent.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor('RTSP at the platform', () => platform.receiving('viartsp'))
    )
    expect((await platform.probe('viartsp')).video).toEqual({ codec: 'h264', width: 426, height: 240 })

    const pull = (id: string, url: string) => ({ id, type: 'input.url', config: { url } })
    const received = await receiver.apply(
      {
        schemaVersion: 1,
        id: 'it-protocols-in',
        nodes: [
          { id: 'udpin', type: 'input.udp', config: { port: udpPort, exposure: 'local' } },
          pull('rtmpin', `rtmp://127.0.0.1:${platform.rtmpPort}/live/viartsp`),
          pull('rtspin', `rtsp://127.0.0.1:${platform.rtspPort}/live/viartsp`),
          pull('httpin', `http://127.0.0.1:${httpPort}/clip.ts`),
          { id: 'o1', type: 'output.rtmp', config: toPlatform(platform, 'fromudp') },
          { id: 'o2', type: 'output.rtmp', config: toPlatform(platform, 'fromrtmp') },
          { id: 'o3', type: 'output.rtmp', config: toPlatform(platform, 'fromrtsp') },
          { id: 'o4', type: 'output.rtmp', config: toPlatform(platform, 'fromhttp') }
        ],
        edges: [
          { id: 'a', source: 'udpin', target: 'o1' },
          { id: 'b', source: 'rtmpin', target: 'o2' },
          { id: 'c', source: 'rtspin', target: 'o3' },
          { id: 'd', source: 'httpin', target: 'o4' }
        ]
      },
      { fromudp: 'fromudp', fromrtmp: 'fromrtmp', fromrtsp: 'fromrtsp', fromhttp: 'fromhttp' }
    )
    expect(received.ok, JSON.stringify(received.diagnostics)).toBe(true)
    for (const key of ['fromudp', 'fromrtmp', 'fromrtsp', 'fromhttp']) {
      await explainOnFailure(
        receiver,
        waitFor(`${key} at the platform`, () => platform.receiving(key))
      )
    }
    // Straight protocol conversion: nothing was re-encoded, so each arrives in the format it left in.
    for (const key of ['fromudp', 'fromrtmp', 'fromrtsp']) {
      expect((await platform.probe(key)).video, key).toEqual({ codec: 'h264', width: 426, height: 240 })
    }
    expect((await platform.probe('fromhttp')).video).toEqual({ codec: 'h264', width: 640, height: 360 })
  })
})

/**
 * The fallback slate an encoder shows while its source is away, when the user
 * has chosen what it should show.
 */
describe('a custom fallback slate', () => {
  const tmp = tempDir('slate')
  let platform: Platform
  let engine: Engine

  beforeAll(async () => {
    platform = await Platform.start(tmp.dir)
    engine = newEngine(join(tmp.dir, 'state'))
  })
  afterAll(async () => {
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('is what viewers get once the source has gone: the chosen picture, in the stream format', async () => {
    const picture = join(tmp.dir, 'starting soon.png')
    execFileSync(FFMPEG, [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=640x360'],
      ...['-frames:v', '1', picture]
    ])
    // A file that is played once and ends: the simplest source that goes away by itself.
    const clip = await makeClip(tmp.dir, 5)
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-slate',
        nodes: [
          { id: 'file', type: 'input.file', config: { path: clip, loop: false } },
          { id: 'enc', type: 'process.encode', config: encoder({ slateImage: picture }) },
          { id: 'out', type: 'output.rtmp', config: toPlatform(platform, 'slate') }
        ],
        edges: [
          { id: 'a', source: 'file', target: 'enc' },
          { id: 'b', source: 'enc', target: 'out' }
        ]
      },
      { slate: 'slate' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor('the stream at the platform', () => platform.receiving('slate'))
    )
    // While the file plays, the picture is the test card, which is not red all over.
    await waitFor('the file to end', () => engine.getSnapshot().nodes.file?.state === 'completed', 30_000)
    await explainOnFailure(
      engine,
      waitFor(
        'the chosen picture at the platform',
        async () => {
          const [r, g, b] = await platform.colorAt('slate', 200, 110, 16)
          return r > 180 && g < 70 && b < 70
        },
        30_000
      )
    )
    // The output was never disconnected to show it, and the format did not change.
    expect(await platform.receiving('slate')).toBe(true)
    expect((await platform.probe('slate')).video).toEqual({ codec: 'h264', width: 426, height: 240 })
  })

  it('goes out before the source has ever connected, when the encoder is set to, and gives way to it', async () => {
    const picture = join(tmp.dir, 'starting soon.png')
    const port = await freeTcpPort()
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-slate-early',
        nodes: [
          {
            id: 'obs',
            type: 'input.rtmpListen',
            config: { port, exposure: 'local', streamKey: { $secret: 'ingest' } }
          },
          {
            id: 'enc',
            type: 'process.encode',
            config: encoder({ slateImage: picture, slateBeforeStart: true })
          },
          { id: 'out', type: 'output.rtmp', config: toPlatform(platform, 'early') }
        ],
        edges: [
          { id: 'a', source: 'obs', target: 'enc' },
          { id: 'b', source: 'enc', target: 'out' }
        ]
      },
      { ingest: 'ingest-key', early: 'early' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)

    // Nobody is sending anything yet, and the destination is already receiving the chosen picture.
    await explainOnFailure(
      engine,
      waitFor('the stream at the platform', () => platform.receiving('early'), 30_000)
    )
    await waitFor('the chosen picture at the platform', async () => {
      const [r, g, b] = await platform.colorAt('early', 200, 110, 16)
      return r > 180 && g < 70 && b < 70
    })
    expect(engine.getSnapshot().nodes.obs?.state).toBe('waiting')
    expect(worker(engine.getSnapshot(), 'encode:enc').state).toBe('waiting')
    const outputPid = worker(engine.getSnapshot(), 'egress:out').pid

    // The show starts: the same connection now carries the live source.
    const info = engine.getSnapshot().ingests[0]!
    const address = ingestAddress(info, '127.0.0.1', 'ingest-key')
    const obs = publishTestPattern(`${address.server}/${address.streamKey}`, '640x360', 30, 'color=c=blue')
    try {
      await explainOnFailure(
        engine,
        waitFor(
          'the live source at the platform',
          async () => {
            const [r, g, b] = await platform.colorAt('early', 200, 110, 16)
            return b > 170 && r < 80 && g < 80
          },
          40_000
        )
      )
      expect(worker(engine.getSnapshot(), 'egress:out').pid).toBe(outputPid)
    } finally {
      await obs.stop()
    }
  })

  it('renders text with punctuation that would break a filter if it were not escaped', async () => {
    const spec = {
      width: 426,
      height: 240,
      fps: 30,
      sampleRate: 48000,
      videoCodec: 'h264' as const,
      text: "Back at 9:30, don't go; [really]"
    }
    const file = await ensureSlate(spec, join(tmp.dir, 'slates'), FFMPEG)
    const size = execFileSync(
      FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'),
      ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file],
      { encoding: 'utf8' }
    )
    expect(size.trim()).toBe('426,240')
    // Asked for again, it is not rendered again.
    expect(await ensureSlate(spec, join(tmp.dir, 'slates'), FFMPEG)).toBe(file)
  })
})
