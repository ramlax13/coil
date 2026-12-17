import { execFileSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import type { Socket } from 'node:dgram'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { freeUdpPort } from '../src/hub/ports'
import type { Engine } from '../src/index'
import { probeHardwareEncoder } from '../src/preflight'
import { captionLinesOf, makeCaptionedClip } from './captions'
import { allRunning, binaries, explainOnFailure, newEngine, sleep, tempDir, waitFor } from './harness'

const FFMPEG = binaries.ffmpeg!
const nvenc = (await probeHardwareEncoder(FFMPEG, 'h264_nvenc')) === null

const encoder = (config: Record<string, unknown> = {}) => ({
  width: 426,
  height: 240,
  videoBitrateKbps: 600,
  preset: 'ultrafast',
  keyframeIntervalSec: 1,
  ...config
})

/** The numbers of the caption lines found, e.g. [3, 4, 5] for "COIL CC 3" and so on. */
const numbers = (lines: string[]): number[] => lines.map((line) => Number(line.split(' ').pop()))

/** Whole lines, one after another with none missing: the captions arrived intact and in step. */
function expectInStep(lines: string[], what: string): void {
  const found = numbers(lines)
  expect(found.length, `${what}: caption lines found`).toBeGreaterThanOrEqual(5)
  for (let i = 1; i < found.length; i++)
    expect(found[i], `${what}: line after ${found[i - 1]}`).toBe(found[i - 1]! + 1)
}

/**
 * Closed captions (CEA-608 carried inside the video, as broadcasters and US
 * platforms expect them). The source clip shows a new numbered line every
 * second. Each branch of the pipeline records what comes out of it, and the
 * recordings are read back with ffmpeg's caption decoder.
 */
describe('closed captions, end to end', () => {
  const tmp = tempDir('captions')
  let engine: Engine
  let clip: string
  let udp: Socket | undefined
  // Three of these encoders share one output format, and so one fallback slate: started together on
  // a fresh state folder, they also prove a slate is rendered once, not raced for.
  const recorded = ['straight', 'h264', 'h265', 'overlay', 'faster', 'slower', ...(nvenc ? ['nvenc'] : [])]
  const dirOf = (branch: string) => join(tmp.dir, `rec-${branch}`)

  beforeAll(async () => {
    for (const branch of recorded) mkdirSync(dirOf(branch))
    engine = newEngine(join(tmp.dir, 'state'))
    clip = await makeCaptionedClip(FFMPEG, tmp.dir)
  })
  afterAll(async () => {
    udp?.close()
    await engine.shutdown()
    tmp.cleanup()
  })

  const linesOf = (branch: string): Promise<string[]> => {
    const files = readdirSync(dirOf(branch)).filter((f) => f.endsWith('.mkv'))
    expect(files.length, `${branch}: recordings`).toBeGreaterThan(0)
    return captionLinesOf(FFMPEG, join(dirOf(branch), files[0]!))
  }

  it('finds captions in a source when asked what it holds', async () => {
    const found = await engine.probeSource('input.file', { path: clip })
    expect(found.ok && found.source.video).toMatchObject({ codec: 'h264', closedCaptions: true })
  })

  it('reads CC1 when a 60 fps recording starts with field-two padding', async () => {
    const dir = join(tmp.dir, 'second-field-first')
    mkdirSync(dir)
    const source = await makeCaptionedClip(FFMPEG, dir, 9, 60)
    const lines = await captionLinesOf(FFMPEG, source)
    expectInStep(lines, 'field-two start')
    expect(numbers(lines).slice(0, 7)).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('carries them through a restream and through encoders', async () => {
    const logo = join(tmp.dir, 'logo.png')
    execFileSync(FFMPEG, [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x32'],
      ...['-frames:v', '1', logo]
    ])
    const record = (branch: string) => ({
      id: `rec-${branch}`,
      type: 'output.record',
      config: { dir: dirOf(branch) }
    })
    const encoders = recorded.filter((b) => b !== 'straight')
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-captions',
        nodes: [
          { id: 'file', type: 'input.file', config: { path: clip } },
          { id: 'h264', type: 'process.encode', config: encoder() },
          { id: 'h265', type: 'process.encode', config: encoder({ videoCodec: 'hevc' }) },
          { id: 'logo', type: 'filter.image', config: { path: logo } },
          { id: 'overlay', type: 'process.encode', config: encoder() },
          { id: 'faster', type: 'process.encode', config: encoder({ fps: 60 }) },
          { id: 'slower', type: 'process.encode', config: encoder({ fps: 25 }) },
          ...(nvenc
            ? [{ id: 'nvenc', type: 'process.encode', config: encoder({ hardware: 'nvidia' }) }]
            : []),
          ...recorded.map(record)
        ],
        edges: [
          { id: 'a', source: 'file', target: 'rec-straight' },
          { id: 'c', source: 'file', target: 'logo' },
          { id: 'd', source: 'logo', target: 'overlay' },
          ...encoders
            .filter((b) => b !== 'overlay')
            .map((b) => ({ id: `in-${b}`, source: 'file', target: b })),
          ...encoders.map((b) => ({ id: `out-${b}`, source: b, target: `rec-${b}` }))
        ]
      },
      {}
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    const recorders = recorded.map((b) => `egress:rec-${b}`)
    await explainOnFailure(
      engine,
      waitFor('every output running', () => allRunning(engine, recorders), 90_000)
    )
    // Captions arrive a line a second, so the recordings need some length to be judged.
    await sleep(14_000)
    await engine.stop()

    // Copied, not encoded: the pictures are the source's own, captions and all.
    expectInStep(await linesOf('straight'), 'straight restream')

    // Decoded and encoded again: the caption data has to be carried across by the encoder.
    expectInStep(await linesOf('h264'), 'H.264 encoder')
    expectInStep(await linesOf('h265'), 'H.265 encoder')
    expectInStep(await linesOf('overlay'), 'encoder with an image composited in')
    expectInStep(await linesOf('faster'), 'encoder at twice the frame rate')
    if (nvenc) expectInStep(await linesOf('nvenc'), 'NVIDIA encoder')
  })

  it('carries them into MPEG-TS, the form broadcast receivers take', async () => {
    // On its own, after the encoders above have stopped: with the machine saturated, datagrams lost
    // on their way to this test would be indistinguishable from lost captions.
    const udpPort = await freeUdpPort()
    const chunks: Buffer[] = []
    udp = createSocket('udp4')
    udp.on('message', (m) => chunks.push(m))
    await new Promise<void>((resolve) => udp!.bind(udpPort, '127.0.0.1', resolve))
    udp.setRecvBufferSize(16 << 20)
    const result = await engine.apply(
      {
        schemaVersion: 1,
        id: 'it-captions-ts',
        nodes: [
          { id: 'file', type: 'input.file', config: { path: clip } },
          { id: 'ts', type: 'output.udp', config: { host: '127.0.0.1', port: udpPort } }
        ],
        edges: [{ id: 'a', source: 'file', target: 'ts' }]
      },
      {}
    )
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
    await explainOnFailure(
      engine,
      waitFor('the MPEG-TS output running', () => allRunning(engine, ['egress:ts']))
    )
    await sleep(10_000)
    await engine.stop()
    const captured = join(tmp.dir, 'captured.ts')
    writeFileSync(captured, Buffer.concat(chunks))
    expectInStep(await captionLinesOf(FFMPEG, captured), 'MPEG-TS over UDP')
  })

  it('loses part of them when an encoder lowers the frame rate, which is why the editor says so', async () => {
    // Caption data is two bytes on each picture. Dropping one picture in six (30 to 25 fps) drops the
    // bytes it carried, so lines arrive with characters missing. This records the limitation: if it
    // ever stops holding, the note in the track picker and in the docs can go.
    //
    // Which pictures are dropped depends on where the encoder happened to start, so now and then a
    // line gets through whole (two of a dozen, in the run that showed this). The claim is therefore
    // "most lines are damaged", measured against the same stretch of the untouched stream, and not
    // "no line survives".
    const whole = (await linesOf('straight')).length
    const lines = await linesOf('slower')
    expect(lines.length, `whole lines after the frame-rate reduction, of ${whole}`).toBeLessThan(whole / 2)
  })
})
