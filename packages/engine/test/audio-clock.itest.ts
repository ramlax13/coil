import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { compile } from '../src/compiler/compile'
import { doc } from '../src/compiler/testing'
import { displayArgv } from '../src/plan/resolve'
import { binaries } from './harness'
import { identifyTone, ToneContinuity } from './tone'

// Test the exact -af sent to FFmpeg. Use synthetic arrival times rather than
// relying on a busy CI host to reproduce a particular TCP delivery pattern.
const plan = compile(
  doc(
    [
      { id: 'source', type: 'input.rtmpListen', config: { streamKey: { $secret: 'key' } } },
      { id: 'encoder', type: 'process.encode' },
      { id: 'out', type: 'output.rtmp', config: { url: 'rtmp://example.test/app/program' } }
    ],
    ['source>encoder', 'encoder>out']
  )
)
const args = displayArgv(plan.workers.find((w) => w.kind === 'encode')!.argv)
const filter = args[args.indexOf('-af') + 1]!

async function render(clock: string, seconds = 8, rate = 48000) {
  const { stdout, stderr } = await promisify(execFile)(
    binaries.ffmpeg!,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=${rate}:duration=${seconds}`,
      '-af',
      `asetpts='${clock}',${filter}`,
      '-ac',
      '1',
      '-ar',
      '8000',
      '-f',
      's16le',
      'pipe:1'
    ],
    { encoding: 'buffer', windowsHide: true, timeout: 15000, maxBuffer: 8 << 20 }
  )
  // In particular, the raw output must have monotonically increasing DTS.
  expect(stderr.toString()).toBe('')
  const meter = new ToneContinuity()
  meter.add(stdout)
  expect(identifyTone(stdout.subarray(-8000))).toBe(440)
  return { quietMs: meter.peakQuietMs, durationMs: stdout.length / 16 }
}

it.each([
  ['128 ms groups', 'floor(T/0.128)*0.128/TB', 48000],
  ['303 ms groups', 'floor(T/0.303)*0.303/TB', 44100],
  ['buffered frames released together', 'if(between(T,2,2.78),2.78/TB,PTS)', 48000],
  ['buffered frames draining over 220 ms', 'if(between(T,2,3),(2.78+0.22*(T-2))/TB,PTS)', 48000],
  ['a burst between groups', 'if(between(T,2,2.78),2.78/TB,floor(T/0.128)*0.128/TB)', 48000]
] as const)('preserves a continuous tone through %s', async (_, clock, rate) => {
  const { quietMs, durationMs } = await render(clock, 8, rate)
  expect(quietMs).toBeLessThan(1)
  expect(Math.abs(durationMs - 8000)).toBeLessThan(20)
})

it.each([0.064, 0.533])('keeps the time occupied by %f seconds of missing audio', async (gap) => {
  // The following frames never catch up. There really are no samples in the gap.
  const { quietMs, durationMs } = await render(`if(gte(T,2),PTS+${gap}/TB,PTS)`)
  expect(Math.abs(quietMs - 1000 * gap)).toBeLessThan(5)
  expect(Math.abs(durationMs - 8000 - 1000 * gap)).toBeLessThan(5)
})

it.each([1.0002, 0.9998])('follows a sustained clock ratio of %f without a dropout', async (ratio) => {
  // 200 ppm for five simulated minutes is 60 ms of skew in either direction.
  const { quietMs, durationMs } = await render(`PTS*${ratio}`, 300)
  expect(quietMs).toBeLessThan(1)
  expect(Math.abs(durationMs - 300000 * ratio)).toBeLessThan(20)
})
