import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { allRunning, audioTracksOf, binaries, newEngine, Platform, tempDir, waitFor, worker } from './harness'

const exec = promisify(execFile)

async function clip(file: string, silent: boolean) {
  const colour = silent ? 'blue' : 'red'
  await exec(
    binaries.ffmpeg!,
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=s=320x180:r=30,drawbox=x=0:y=0:w=64:h=64:color=${colour}:t=fill`,
      ...(silent ? [] : ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000']),
      '-t',
      silent ? '16' : '8',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-g',
      '30',
      '-pix_fmt',
      'yuv420p',
      ...(silent ? [] : ['-c:a', 'aac', '-ac', '2']),
      '-f',
      silent ? 'mp4' : 'mpegts',
      file
    ],
    { windowsHide: true, timeout: 30000 }
  )
}

it('plays AAC in a transport-stream file, rejects bad live edits and supplies silence only on request', async () => {
  const tmp = tempDir('file-media')
  const engine = newEngine(join(tmp.dir, 'state'))
  const platform = await Platform.start(tmp.dir)
  try {
    const ts = join(tmp.dir, 'recording.dat') // deliberately misleading extension
    const video = join(tmp.dir, 'video.mp4')
    const broken = join(tmp.dir, 'broken.mp4')
    await clip(ts, false)
    await clip(video, true)
    await writeFile(broken, 'not a recording')
    const doc = (path: string, config: Record<string, unknown> = {}) => ({
      schemaVersion: 1,
      id: 'file-media',
      nodes: [
        { id: 'file', type: 'input.file', config: { path, ...config } },
        {
          id: 'program',
          type: 'process.encode',
          config: {
            width: 320,
            height: 180,
            videoBitrateKbps: 600,
            preset: 'ultrafast',
            keyframeIntervalSec: 1
          }
        },
        { id: 'send', type: 'output.rtmp', config: { url: platform.server() + '/program' } }
      ],
      edges: [
        { id: 'a', source: 'file', target: 'program' },
        { id: 'b', source: 'program', target: 'send' }
      ]
    })
    const response = await engine.apply(doc(ts))
    expect(response.ok, JSON.stringify(response.diagnostics)).toBe(true)
    const snapshot = () => engine.getSnapshot()
    const running = () =>
      allRunning(engine, ['source:file', 'encode:program', 'egress:send']) &&
      snapshot().outputs?.[0]?.state === 'running'
    await waitFor(
      'the transport stream to reach the receiver',
      async () => running() && (await platform.receiving('program'))
    )
    const before = snapshot()
    const pids = () => snapshot().workers.map((w) => w.pid)
    expect(engine.plan(doc(ts)).diff?.restart).toEqual([])
    expect((await engine.apply(doc(ts))).diff?.restart).toEqual([])
    expect(pids()).toEqual(before.workers.map((w) => w.pid))
    const original = engine.planId
    const bytes = await platform.bytes('program')
    for (const [edit, code] of [
      [doc(broken), 'file.unreadable'],
      [doc(video), 'file.noAudio'],
      [doc(ts, { audioTracks: '2' }), 'file.missingTrack']
    ] as const) {
      expect(await engine.preflight(edit)).toContainEqual(
        expect.objectContaining({ severity: 'error', code })
      )
      const rejected = await engine.apply(edit)
      expect(rejected.ok).toBe(false)
      expect(rejected.diagnostics.map((d) => d.code)).toContain(code)
      expect(engine.planId).toBe(original)
      expect(pids()).toEqual(before.workers.map((w) => w.pid))
    }
    const [red, tones] = await Promise.all([
      platform.colorAt('program', 8, 8),
      audioTracksOf(platform.reading('program'))
    ])
    expect(red[0]).toBeGreaterThan(180)
    expect(red[2]).toBeLessThan(70)
    expect(tones.map((track) => track.hz)).toEqual([440])
    expect(await platform.bytes('program')).toBeGreaterThan(bytes + 64000)
    expect(pids()).toEqual(before.workers.map((w) => w.pid))

    const silent = doc(video, { allowSilentVideo: true, loop: false })
    const changed = await engine.apply(silent)
    expect(changed.ok, JSON.stringify(changed.diagnostics)).toBe(true)
    expect(changed.diagnostics).toContainEqual(
      expect.objectContaining({ severity: 'warning', code: 'file.silentStereo' })
    )
    expect(engine.plan(silent).diff?.restart).toEqual([])
    await waitFor('approved video, not the slate', async () => {
      if (!running()) return false
      const rgb = await platform.colorAt('program', 8, 8)
      return rgb[2] > 180 && rgb[0] < 70
    })
    const { stdout: pcm } = await exec(
      binaries.ffmpeg!,
      [
        '-hide_banner',
        '-nostdin',
        '-loglevel',
        'error',
        ...platform.reading('program'),
        '-map',
        '0:a:0',
        '-t',
        '1.5',
        '-ar',
        '8000',
        '-f',
        's16le',
        'pipe:1'
      ],
      { encoding: 'buffer', windowsHide: true, timeout: 15000 }
    )
    // At least one second of decoded stereo. An absent track must never pass as silence.
    expect(pcm.length).toBeGreaterThanOrEqual(32000)
    let peak = 0
    for (let i = pcm.length - 32000; i < pcm.length; i += 2)
      peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
    expect(peak).toBeLessThanOrEqual(2)
    await waitFor(
      'the video to end despite the infinite silence source',
      () => worker(snapshot(), 'source:file').state === 'completed',
      22000
    )
    expect(worker(snapshot(), 'egress:send').pid).toBe(worker(before, 'egress:send').pid)
    expect(await platform.receiving('program')).toBe(true)
  } finally {
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  }
})
