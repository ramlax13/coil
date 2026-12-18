import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createSocket } from 'node:dgram'
import type { Socket } from 'node:dgram'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ingestAddress } from '../src/hub/config'
import { freeTcpPort, freeUdpPort } from '../src/hub/ports'
import { callHost, HostService, MemorySecretStore } from '../src/index'
import type { Engine } from '../src/index'
import {
  allRunning,
  audioTracksOf,
  binaries,
  copyOfHls,
  explainOnFailure,
  makeTrackClip,
  newEngine,
  Platform,
  programOf,
  tempDir,
  waitFor,
  worker
} from './harness'

const FFMPEG = binaries.ffmpeg!

const encoder = (config: Record<string, unknown> = {}) => ({
  width: 426,
  height: 240,
  videoBitrateKbps: 600,
  preset: 'ultrafast',
  keyframeIntervalSec: 1,
  ...config
})

/** Collect what arrives on a UDP port, byte for byte: remuxing it would rewrite the very ids under test. */
function captureUdp(port: number): { socket: Socket; bytes: () => number; save: (file: string) => void } {
  const chunks: Buffer[] = []
  let total = 0
  const socket = createSocket('udp4')
  socket.on('message', (m) => {
    chunks.push(m)
    total += m.length
  })
  socket.bind(port, '127.0.0.1')
  return { socket, bytes: () => total, save: (file) => writeFileSync(file, Buffer.concat(chunks)) }
}

const tones = (tracks: { hz: number }[]) => tracks.map((t) => t.hz)

/**
 * Audio tracks, run for real. The source clip has three tracks, each a
 * different tone with a different language label (eng 440 Hz, spa 880 Hz,
 * fra 1320 Hz), so every check below is of which sound actually arrived where.
 */
describe('audio tracks, end to end', () => {
  const tmp = tempDir('tracks')
  const recordings = join(tmp.dir, 'recordings')
  const ingestRecordings = join(tmp.dir, 'ingest-recordings')
  const hlsDir = join(tmp.dir, 'hls')
  let platform: Platform
  let engine: Engine
  let clip: string
  let capture: ReturnType<typeof captureUdp> | undefined
  let publisher: ChildProcess | undefined
  let host: HostService

  beforeAll(async () => {
    for (const dir of [recordings, ingestRecordings, hlsDir]) mkdirSync(dir)
    platform = await Platform.start(tmp.dir)
    engine = newEngine(join(tmp.dir, 'state'))
    clip = await makeTrackClip(tmp.dir)
    host = new HostService({ engine, secrets: new MemorySecretStore(), appDir: join(tmp.dir, 'app') })
  })
  afterAll(async () => {
    publisher?.kill('SIGKILL')
    capture?.socket.close()
    host.dispose()
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('lists what a source holds before anything runs, and says so plainly when it cannot', async () => {
    const found = await callHost(host, 'source.probe', { type: 'input.file', config: { path: clip } })
    expect(found).toEqual({
      ok: true,
      source: {
        video: { codec: 'h264', width: 640, height: 360, fps: 30 },
        audio: [
          { position: 1, codec: 'aac', channels: 2, layout: 'stereo', sampleRate: 48000, language: 'eng' },
          { position: 2, codec: 'aac', channels: 2, layout: 'stereo', sampleRate: 48000, language: 'spa' },
          { position: 3, codec: 'aac', channels: 2, layout: 'stereo', sampleRate: 48000, language: 'fra' }
        ],
        subtitles: []
      }
    })
    // Nothing was started to find that out.
    expect(engine.getSnapshot().workers).toEqual([])

    const missing = await callHost(host, 'source.probe', {
      type: 'input.file',
      config: { path: join(tmp.dir, 'nothing-here.mkv') }
    })
    expect(missing.ok).toBe(false)
    expect(!missing.ok && missing.error).toMatch(/No such file or directory/)

    // Settings that are not filled in yet, and blocks with no source of their own, are answered, not thrown.
    expect(await callHost(host, 'source.probe', { type: 'input.file', config: {} })).toEqual({
      ok: false,
      error: 'Fill in the settings above first'
    })
    expect(await callHost(host, 'source.probe', { type: 'output.rtmp', config: {} })).toMatchObject({
      ok: false
    })
    // What is run is built by the block: a document's worth of settings, never arguments.
    await expect(
      host.call('source.probe', { type: 'input.file', config: 'C:/a.mkv -f lavfi' })
    ).rejects.toThrow(/source.probe/)
  })

  it('restreams one chosen track, picked by position or by language, and says when it is not there', async () => {
    const file = (id: string, audioTracks: string) => ({
      id,
      type: 'input.file',
      config: { path: clip, audioTracks }
    })
    const to = (id: string) => ({
      id,
      type: 'output.rtmp',
      config: { url: platform.server(), streamKey: { $secret: id } }
    })
    const udpPort = await freeUdpPort()
    const live = {
      schemaVersion: 1,
      id: 'it-tracks-one',
      nodes: [
        file('spanish', 'spa'),
        file('third', '3'),
        // Listens on a port nothing sends to: there only to be a source that is in use.
        { id: 'feed', type: 'input.udp', config: { port: udpPort, exposure: 'local' } },
        to('out-spa'),
        to('out-third'),
        to('out-feed')
      ],
      edges: [
        { id: 'a', source: 'spanish', target: 'out-spa' },
        { id: 'b', source: 'third', target: 'out-third' },
        { id: 'd', source: 'feed', target: 'out-feed' }
      ]
    }
    const secrets = { 'out-spa': 'spa', 'out-third': 'third', 'out-deu': 'deu', 'out-feed': 'feed' }
    const result = await engine.apply(live, secrets)
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor(
        'both tracks at the platform',
        async () => (await platform.receiving('spa')) && (await platform.receiving('third'))
      )
    )
    // One track each, and the right one.
    expect(tones(await audioTracksOf(platform.reading('spa')))).toEqual([880])
    expect(tones(await audioTracksOf(platform.reading('third')))).toEqual([1320])

    // The clip has no German track. Catch that before changing the two live feeds.
    const before = engine.getSnapshot()
    const previous = [await platform.bytes('spa'), await platform.bytes('third')]
    const candidate = {
      ...live,
      nodes: [...live.nodes, file('german', 'deu'), to('out-deu')],
      edges: [...live.edges, { id: 'c', source: 'german', target: 'out-deu' }]
    }
    const rejected = await engine.apply(candidate, secrets)
    expect(rejected.ok).toBe(false)
    expect(rejected.diagnostics).toContainEqual(
      expect.objectContaining({
        severity: 'error',
        code: 'file.missingTrack',
        nodeId: 'german',
        field: 'audioTracks'
      })
    )
    expect(engine.getSnapshot().planId).toBe(before.planId)
    expect(engine.getSnapshot().workers.some((w) => w.id === 'source:german')).toBe(false)
    await waitFor(
      'both live feeds to advance after the refused edit',
      async () =>
        (await platform.bytes('spa')) > previous[0]! && (await platform.bytes('third')) > previous[1]!
    )
    for (const id of ['source:spanish', 'source:third', 'egress:out-spa', 'egress:out-third'])
      expect(worker(engine.getSnapshot(), id).pid, id).toBe(worker(before, id).pid)
    expect(await platform.receiving('deu')).toBe(false)

    // A file can be looked at while it plays. A UDP port has one listener, and the pipeline is it.
    const whilePlaying = await callHost(host, 'source.probe', {
      nodeId: 'spanish',
      type: 'input.file',
      config: { path: clip }
    })
    expect(whilePlaying.ok && whilePlaying.source.audio.map((t) => t.language)).toEqual(['eng', 'spa', 'fra'])
    const inUse = await callHost(host, 'source.probe', {
      nodeId: 'feed',
      type: 'input.udp',
      config: { port: udpPort, exposure: 'local' }
    })
    expect(inUse.ok).toBe(false)
    expect(!inUse.ok && inUse.error).toMatch(/Stop the pipeline to detect its tracks/)
  })

  it('carries three tracks through an encoder and gives every output its own choice of them', async () => {
    const udpPort = await freeUdpPort()
    capture = captureUdp(udpPort)
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-tracks-many',
        nodes: [
          // Reordered on the way in: spa, eng, fra.
          { id: 'file', type: 'input.file', config: { path: clip, audioTracks: 'spa, eng, 3' } },
          { id: 'enc', type: 'process.encode', config: encoder() },
          // A second branch off the same source with settings of its own.
          { id: 'small', type: 'process.encode', config: encoder({ width: 320, height: 180 }) },
          {
            id: 'rec',
            type: 'output.record',
            config: { dir: recordings, audioLanguages: 'spa, eng, fra' }
          },
          {
            id: 'second',
            type: 'output.rtmp',
            config: { url: platform.server(), streamKey: { $secret: 'second' }, audioTrack: 2 }
          },
          {
            id: 'udp',
            type: 'output.udp',
            config: {
              host: '127.0.0.1',
              port: udpPort,
              audioTracks: '3, 1',
              audioLanguages: 'fra, spa',
              pmtPid: 480,
              videoPid: 481,
              audioPid: 482,
              serviceId: 7,
              serviceName: 'Channel One, HD',
              serviceProvider: 'Coil test'
            }
          },
          {
            id: 'third',
            type: 'output.rtmp',
            config: { url: platform.server(), streamKey: { $secret: 'third' }, audioTrack: 3 }
          }
        ],
        edges: [
          { id: 'a', source: 'file', target: 'enc' },
          { id: 'b', source: 'file', target: 'small' },
          { id: 'c', source: 'enc', target: 'rec' },
          { id: 'd', source: 'enc', target: 'second' },
          { id: 'e', source: 'enc', target: 'udp' },
          { id: 'f', source: 'small', target: 'third' }
        ]
      },
      { second: 'second-track', third: 'third-track' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    const ids = [
      'source:file',
      'encode:enc',
      'encode:small',
      'egress:rec',
      'egress:second',
      'egress:udp',
      'egress:third'
    ]
    await explainOnFailure(
      engine,
      waitFor('everything running', () => allRunning(engine, ids), 60_000)
    )

    // Two RTMP destinations, each sent a different single track, one from each encoder.
    await waitFor(
      'both at the platform',
      async () => (await platform.receiving('second-track')) && (await platform.receiving('third-track'))
    )
    expect((await platform.probe('second-track')).video).toMatchObject({ width: 426, height: 240 })
    expect(tones(await audioTracksOf(platform.reading('second-track')))).toEqual([440])
    expect((await platform.probe('third-track')).video).toMatchObject({ width: 320, height: 180 })
    expect(tones(await audioTracksOf(platform.reading('third-track')))).toEqual([1320])

    // The MPEG-TS output: two tracks in the order asked for, labelled, on the PIDs asked for.
    await waitFor('a few seconds of UDP', () => capture!.bytes() > 600_000, 30_000)
    const captured = join(tmp.dir, 'captured.ts')
    capture.save(captured)
    expect(await audioTracksOf(['-i', captured])).toEqual([
      { hz: 1320, language: 'fra', pid: 482 },
      { hz: 880, language: 'spa', pid: 483 }
    ])
    expect(await programOf(captured)).toEqual({
      serviceId: 7,
      pmtPid: 480,
      pcrPid: 481,
      videoPid: 481,
      serviceName: 'Channel One, HD',
      serviceProvider: 'Coil test'
    })
  })

  it('keeps every output connected, on a slate with the same tracks, while the encoder restarts', async () => {
    const before = engine.getSnapshot()
    const encodePid = worker(before, 'encode:enc').pid!
    const egress = ['egress:rec', 'egress:second', 'egress:udp']
    const pids = egress.map((id) => worker(before, id).pid)
    process.kill(encodePid, 'SIGKILL')
    await explainOnFailure(
      engine,
      waitFor('the encoder to return', () => {
        const w = worker(engine.getSnapshot(), 'encode:enc')
        return w.state === 'running' && w.pid !== encodePid
      })
    )
    // Had the slate carried a different number of tracks, these copies would have ended.
    const after = engine.getSnapshot()
    expect(egress.map((id) => worker(after, id).pid)).toEqual(pids)
    expect(egress.map((id) => worker(after, id).state)).toEqual(['running', 'running', 'running'])

    await engine.stop()
    const files = readdirSync(recordings).filter((f) => f.endsWith('.mkv'))
    expect(files).toHaveLength(1)
    expect(await audioTracksOf(['-i', join(recordings, files[0]!)])).toEqual([
      { hz: 880, language: 'spa' },
      { hz: 440, language: 'eng' },
      { hz: 1320, language: 'fra' }
    ])
  })

  it('takes several tracks from an ingest and from the test signal', async () => {
    const ingestPort = await freeTcpPort()
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-tracks-sources',
        nodes: [
          {
            id: 'bars',
            type: 'input.testPattern',
            config: { width: 640, height: 360, audioTrackCount: 2 }
          },
          {
            id: 'rtsp',
            type: 'output.rtsp',
            config: { url: `rtsp://127.0.0.1:${platform.rtspPort}/live/bars` }
          },
          { id: 'hls', type: 'output.hls', config: { dir: hlsDir, segmentSeconds: 1, audioTrack: 2 } },
          {
            id: 'obs',
            type: 'input.rtmpListen',
            config: {
              port: ingestPort,
              exposure: 'local',
              streamKey: { $secret: 'ingest' },
              audioTrackCount: 2
            }
          },
          { id: 'enc', type: 'process.encode', config: encoder() },
          {
            id: 'rec',
            type: 'output.record',
            config: { dir: ingestRecordings, format: 'ts', audioLanguages: 'spa, eng' }
          }
        ],
        edges: [
          { id: 'a', source: 'bars', target: 'rtsp' },
          { id: 'b', source: 'bars', target: 'hls' },
          { id: 'c', source: 'obs', target: 'enc' },
          { id: 'd', source: 'enc', target: 'rec' }
        ]
      },
      { ingest: 'ingest-key' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)

    // The test signal: 1 kHz on the first track, 440 Hz on the second.
    await explainOnFailure(
      engine,
      waitFor('the test signal at the platform', () => platform.receiving('bars'))
    )
    expect(
      tones(
        await audioTracksOf([
          '-rtsp_transport',
          'tcp',
          '-i',
          `rtsp://127.0.0.1:${platform.rtspPort}/live/bars`
        ])
      )
    ).toEqual([1000, 440])
    // HLS takes one track; it was told to take the second.
    const playlist = await explainOnFailure(engine, copyOfHls(hlsDir, join(tmp.dir, 'hls-copy')))
    // FFmpeg resolves an absolute segment URL containing '#' as a fragment on Windows.
    expect(tones(await audioTracksOf(['-i', basename(playlist)], dirname(playlist)))).toEqual([440])
    expect(worker(engine.getSnapshot(), 'egress:hls').restarts).toBe(0)

    // An encoder that sends two audio tracks over RTMP, Spanish first.
    const info = engine.getSnapshot().ingests[0]!
    const address = ingestAddress(info, '127.0.0.1', 'ingest-key')
    publisher = spawn(
      FFMPEG,
      [
        ...['-hide_banner', '-loglevel', 'error', '-stream_loop', '-1', '-re', '-i', clip],
        ...['-map', '0:v:0', '-map', '0:a:1', '-map', '0:a:0', '-c', 'copy', '-f', 'flv'],
        `${address.server}/${address.streamKey}`
      ],
      { stdio: 'ignore', windowsHide: true }
    )
    await explainOnFailure(
      engine,
      waitFor('the ingest recorded', () => allRunning(engine, ['encode:enc', 'egress:rec']), 60_000)
    )
    const encodePid = worker(engine.getSnapshot(), 'encode:enc').pid

    // The sender goes away. The hub stands in with a stream of the same two tracks, so the encoder,
    // which insists on both, keeps running.
    publisher.kill('SIGKILL')
    await waitFor('the ingest to notice', () => engine.getSnapshot().nodes.obs?.state === 'waiting')
    expect(worker(engine.getSnapshot(), 'encode:enc')).toMatchObject({ state: 'running', pid: encodePid })

    await engine.stop()
    const files = readdirSync(ingestRecordings).filter((f) => f.endsWith('.ts'))
    expect(files).toHaveLength(1)
    expect(await audioTracksOf(['-i', join(ingestRecordings, files[0]!)])).toMatchObject([
      { hz: 880, language: 'spa' },
      { hz: 440, language: 'eng' }
    ])
  })
})
