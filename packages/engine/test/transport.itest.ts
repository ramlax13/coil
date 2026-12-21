import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { freeUdpPort } from '../src/hub/ports'
import {
  audioTracksOf,
  binaries,
  explainOnFailure,
  newEngine,
  Platform,
  programOf,
  tempDir,
  waitFor
} from './harness'

function peer(args: string[], timeout = 45_000) {
  const child: ChildProcess = spawn(
    binaries.ffmpeg!,
    ['-hide_banner', '-nostdin', '-loglevel', 'error', ...args],
    { windowsHide: true, stdio: 'ignore', timeout }
  )
  const result = new Promise<number | null>((resolve) => {
    child.once('close', resolve)
    child.once('error', () => resolve(null))
  })
  return {
    result,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await result
    }
  }
}

it('preserves a live HEVC picture and AAC when restreaming SRT directly to enhanced RTMP', async () => {
  const tmp = tempDir('hevc-copy')
  const engine = newEngine(join(tmp.dir, 'state'))
  let platform: Platform | undefined
  let source: ReturnType<typeof peer> | undefined
  const key = 'f1eld+A&B%?'
  try {
    const sink = (platform = await Platform.start(tmp.dir))
    const applied = await engine.apply(
      {
        schemaVersion: 1,
        id: 'direct',
        nodes: [
          {
            id: 'feed',
            type: 'input.srtListen',
            config: { port: await freeUdpPort(), exposure: 'local', streamKey: { $secret: 'feed' } }
          },
          { id: 'dest', type: 'output.rtmp', config: { url: sink.server() + '/direct' } }
        ],
        edges: [{ id: 'e', source: 'feed', target: 'dest' }]
      },
      { feed: key }
    )
    expect(applied.ok, JSON.stringify(applied.diagnostics)).toBe(true)
    const address = engine.activeIngestAddress('feed', () => '127.0.0.1')!
    expect(address.server).toContain(encodeURIComponent(key))
    source = peer([
      '-re',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=426x240:r=30',
      '-re',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-c:v',
      'libx265',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-x265-params',
      'pools=2:log-level=error',
      '-g',
      '30',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-f',
      'mpegts',
      address.server
    ])
    await explainOnFailure(
      engine,
      waitFor('HEVC restream', () => sink.receiving('direct'))
    )
    expect(await sink.probe('direct')).toMatchObject({
      video: { codec: 'hevc', width: 426, height: 240 },
      audio: { codec: 'aac', sampleRate: 48000 }
    })
    expect((await sink.colorAt('direct', 16, 16))[2]).toBeGreaterThan(200)
    expect(engine.getSnapshot().workers[0]?.restarts).toBe(0)
    for (const secret of [key, encodeURIComponent(key)])
      expect(JSON.stringify(engine.logTail('hub'))).not.toContain(secret)
  } finally {
    await source?.close()
    await engine.shutdown()
    await platform?.down()
    tmp.cleanup()
  }
})

it('delivers an encrypted SRT program to a listener using a passphrase with query punctuation', async () => {
  const tmp = tempDir('encrypted')
  const engine = newEngine(join(tmp.dir, 'state'))
  let receiver: ReturnType<typeof peer> | undefined
  const pass = 'Test+SRT?%&=key!'
  try {
    const file = join(tmp.dir, 'received.ts')
    const port = await freeUdpPort()
    // Give the peer the original bytes as an AVOption, independently of Coil's URL encoding.
    receiver = peer([
      '-passphrase',
      pass,
      '-enforced_encryption',
      '1',
      '-i',
      `srt://127.0.0.1:${port}?mode=listener&listen_timeout=30000000`,
      '-t',
      '6',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-c',
      'copy',
      '-f',
      'mpegts',
      file
    ])
    const pipeline = {
      schemaVersion: 1,
      id: 'encrypted',
      nodes: [
        { id: 'bars', type: 'input.testPattern', config: { width: 426, height: 240 } },
        { id: 'out', type: 'output.srt', config: { host: '127.0.0.1', port, passphrase: { $secret: 'srt' } } }
      ],
      edges: [{ id: 'e', source: 'bars', target: 'out' }]
    }
    const result = await engine.apply(pipeline, { srt: pass })
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      receiver.result.then((code) => expect(code).toBe(0))
    )
    expect(existsSync(file)).toBe(true)
    expect((await programOf(file)).videoPid).toBeDefined()
    expect(await audioTracksOf(['-i', file])).toMatchObject([{ hz: 1000 }])
    const visible = JSON.stringify([
      engine.getSnapshot(),
      engine.logTail('egress:out'),
      engine.describeCommands(engine.plan(pipeline).plan)
    ])
    for (const secret of [pass, encodeURIComponent(pass)]) expect(visible).not.toContain(secret)
  } finally {
    await receiver?.close()
    await engine.shutdown()
    tmp.cleanup()
  }
})
