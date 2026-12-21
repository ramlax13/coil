import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { freeUdpPort } from '../src/hub/ports'
import { ingestAddress } from '../src/index'
import type { Engine } from '../src/index'
import {
  allRunning,
  binaries,
  explainOnFailure,
  makeClip,
  newEngine,
  Platform,
  tempDir,
  waitFor
} from './harness'

/**
 * Every block type that the other integration files do not cover: HLS and
 * recording to disk, SRT out, SRT pull, and SRT ingest. Two engines run side
 * by side, the second consuming what the first sends to the "platform".
 */
describe('remaining block types, end to end', () => {
  const tmp = tempDir('protocols')
  const hlsDir = join(tmp.dir, 'hls')
  const recDir = join(tmp.dir, 'rec')
  let sender: Engine
  let receiver: Engine
  let platform: Platform
  let srtPublisher: ReturnType<typeof spawn> | undefined

  beforeAll(async () => {
    mkdirSync(hlsDir)
    mkdirSync(recDir)
    platform = await Platform.start(tmp.dir)
    sender = newEngine(join(tmp.dir, 'state-sender'))
    receiver = newEngine(join(tmp.dir, 'state-receiver'))
  })
  afterAll(async () => {
    srtPublisher?.kill('SIGKILL')
    await receiver.shutdown()
    await sender.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('writes HLS, records to disk and sends SRT from one encode', async () => {
    const clip = await makeClip(tmp.dir)
    const result = await sender.apply(
      {
        schemaVersion: 1,
        id: 'it-sender',
        nodes: [
          { id: 'file', type: 'input.file', config: { path: clip } },
          {
            id: 'enc',
            type: 'process.encode',
            config: {
              width: 426,
              height: 240,
              videoBitrateKbps: 600,
              preset: 'ultrafast',
              keyframeIntervalSec: 1
            }
          },
          { id: 'hls', type: 'output.hls', config: { dir: hlsDir, segmentSeconds: 1, playlistSize: 4 } },
          { id: 'rec', type: 'output.record', config: { dir: recDir } },
          {
            id: 'srt',
            type: 'output.srt',
            config: { host: '127.0.0.1', port: platform.srtPort, streamId: 'publish:live/viasrt' }
          }
        ],
        edges: [
          { id: 'e1', source: 'file', target: 'enc' },
          { id: 'e2', source: 'enc', target: 'hls' },
          { id: 'e3', source: 'enc', target: 'rec' },
          { id: 'e4', source: 'enc', target: 'srt' }
        ]
      },
      {}
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await waitFor('all outputs running', () => allRunning(sender, ['egress:hls', 'egress:rec', 'egress:srt']))

    await waitFor('an HLS playlist with segments', () => {
      try {
        return (readFileSync(join(hlsDir, 'playlist.m3u8'), 'utf8').match(/\.ts/g) ?? []).length >= 3
      } catch {
        return false
      }
    })
    await waitFor('a growing recording', () => {
      const files = readdirSync(recDir).filter((f) => /^rec-\d{8}-\d{6}\.mkv$/.test(f))
      return files.length === 1 && statSync(join(recDir, files[0]!)).size > 50_000
    })
    await waitFor('SRT arriving at the platform', () => platform.receiving('viasrt'))
    expect((await platform.probe('viasrt')).video).toEqual({ codec: 'h264', width: 426, height: 240 })
  })

  it('pulls a stream over SRT and accepts one over SRT ingest', async () => {
    const ingestPort = await freeUdpPort()
    const result = await receiver.apply(
      {
        schemaVersion: 1,
        id: 'it-receiver',
        nodes: [
          {
            id: 'pull',
            type: 'input.srtCaller',
            config: { host: '127.0.0.1', port: platform.srtPort, streamId: 'read:live/viasrt' }
          },
          {
            id: 'pulled',
            type: 'output.rtmp',
            config: { url: platform.server(), streamKey: { $secret: 'pulled' } }
          },
          { id: 'cam', type: 'input.srtListen', config: { port: ingestPort, streamKey: { $secret: 'cam' } } },
          {
            id: 'enc',
            type: 'process.encode',
            config: { width: 320, height: 180, videoBitrateKbps: 400, preset: 'ultrafast' }
          },
          {
            id: 'pushed',
            type: 'output.rtmp',
            config: { url: platform.server(), streamKey: { $secret: 'pushed' } }
          }
        ],
        edges: [
          { id: 'e1', source: 'pull', target: 'pulled' },
          { id: 'e2', source: 'cam', target: 'enc' },
          { id: 'e3', source: 'enc', target: 'pushed' }
        ]
      },
      { pulled: 'pulled', pushed: 'pushed', cam: 'camera-key-123' }
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)

    // SRT pull → straight restream.
    await explainOnFailure(
      receiver,
      waitFor('pulled stream at the platform', () => platform.receiving('pulled'))
    )
    expect((await platform.probe('pulled')).video).toEqual({ codec: 'h264', width: 426, height: 240 })

    // SRT ingest: an encoder calls in with the key, as a hardware encoder would.
    const address = ingestAddress(receiver.getSnapshot().ingests[0]!, '127.0.0.1', 'camera-key-123')
    srtPublisher = spawn(
      binaries.ffmpeg!,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-re',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=30',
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
        // Eight seconds between keyframes, so the encoder joins between two of them. It must wait for the
        // picture, not start with the sound alone.
        '-g',
        '240',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-f',
        'mpegts',
        address.server
      ],
      { stdio: 'ignore', windowsHide: true }
    )
    await waitFor('SRT ingest online', () => receiver.getSnapshot().nodes.cam?.state === 'running')
    await explainOnFailure(
      receiver,
      waitFor('ingested stream at the platform', () => platform.receiving('pushed'))
    )
    expect((await platform.probe('pushed')).video).toEqual({ codec: 'h264', width: 320, height: 180 })
  })
})
