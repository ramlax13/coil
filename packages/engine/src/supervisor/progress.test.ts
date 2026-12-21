import { describe, expect, it } from 'vitest'
import { LineSplitter, ProgressParser, reasonLine } from './progress'
import type { ProgressRecord } from './progress'

const BLOCK = [
  'frame=150',
  'fps=30.00',
  'stream_0_0_q=28.0',
  'bitrate=2500.3kbits/s',
  'total_size=1562500',
  'out_time_us=5000000',
  'out_time_ms=5000000',
  'out_time=00:00:05.000000',
  'dup_frames=1',
  'drop_frames=2',
  'speed=1.01x',
  'progress=continue',
  ''
].join('\n')

describe('LineSplitter', () => {
  it('preserves a UTF-8 key split across reads, and discards an entire oversized line', () => {
    const lines: string[] = []
    const splitter = new LineSplitter((line) => lines.push(line), 24)
    const raw = Buffer.from('clé-🎬\nprivate-key-' + 'x'.repeat(60000) + '-suffix\nnext')
    for (const byte of raw) splitter.push(Uint8Array.of(byte))
    splitter.flush()
    expect(lines).toEqual(['clé-🎬', '[overlong process line omitted]', 'next'])
  })
  it('reassembles lines split across chunks and handles CRLF and bare CR', () => {
    const lines: string[] = []
    const s = new LineSplitter((l) => lines.push(l))
    s.push('one\r\ntw')
    s.push('o\rthr')
    s.push(Buffer.from('ee\n\nfour'))
    expect(lines).toEqual(['one', 'two', 'three'])
    s.flush()
    expect(lines).toEqual(['one', 'two', 'three', 'four'])
  })
})

describe('ProgressParser', () => {
  it('parses a progress block', () => {
    const records: ProgressRecord[] = []
    new ProgressParser((r) => records.push(r)).push(BLOCK)
    expect(records).toEqual([
      {
        outTimeUs: 5_000_000,
        videoFrames: 150,
        fps: 30,
        bitrateKbps: 2500.3,
        speed: 1.01,
        dropFrames: 2,
        dupFrames: 1,
        end: false
      }
    ])
  })

  it('gives the same result however the bytes are chunked', () => {
    for (const size of [1, 2, 7, 64]) {
      const records: ProgressRecord[] = []
      const parser = new ProgressParser((r) => records.push(r))
      const data = BLOCK + BLOCK.replace('5000000', '5500000')
      for (let i = 0; i < data.length; i += size) parser.push(data.slice(i, i + size))
      expect(records.map((r) => r.outTimeUs)).toEqual([5_000_000, 5_500_000])
    }
  })

  it('reports N/A values as missing rather than as zero', () => {
    const records: ProgressRecord[] = []
    new ProgressParser((r) => records.push(r)).push(
      'bitrate=N/A\nout_time_us=N/A\nspeed=N/A\nprogress=continue\n'
    )
    expect(records).toEqual([{ outTimeUs: null, end: false }])
  })

  it('splits on the first = only and flags the final block', () => {
    const records: ProgressRecord[] = []
    new ProgressParser((r) => records.push(r)).push('weird=a=b=c\nnot a pair\nout_time_us=10\nprogress=end\n')
    expect(records).toEqual([{ outTimeUs: 10, end: true }])
  })

  it('does not carry values over from one block to the next', () => {
    const records: ProgressRecord[] = []
    const parser = new ProgressParser((r) => records.push(r))
    parser.push('fps=30\nout_time_us=1\nprogress=continue\n')
    parser.push('out_time_us=2\nprogress=continue\n')
    expect(records[1]).toEqual({ outTimeUs: 2, end: false })
  })
})

describe('reasonLine', () => {
  const reasonOf = (lines: string[]) =>
    lines.reduce<string | undefined>((previous, line) => reasonLine(previous, line), undefined)

  it('is the last line a process wrote', () => {
    expect(reasonOf(['Opening input', 'Connection refused'])).toBe('Connection refused')
  })

  it('looks past the lines ffmpeg closes a failure with, to the one that says why', () => {
    expect(
      reasonOf([
        "Stream map '' matches no streams.",
        "To ignore this, add a trailing '?' to the map.",
        "Failed to set value '0:a:m:language:deu' for option 'map': Invalid argument",
        'Error parsing options for output file rtsp://127.0.0.1/src/a.',
        'Error opening output files: Invalid argument'
      ])
    ).toMatch(/^A track this block is set to use is not in the stream it reads/)
    expect(reasonOf(['[flv] Failed to update header', 'Conversion failed!'])).toBe(
      '[flv] Failed to update header'
    )
  })

  it('still reports a closing line when it is all there is', () => {
    expect(reasonOf(['Error opening input files: No such file or directory'])).toBe(
      'Error opening input files: No such file or directory'
    )
  })
})
