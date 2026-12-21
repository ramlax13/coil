import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * Test helper: put CEA-608 closed captions into an H.264 stream.
 *
 * ffmpeg can carry and read embedded captions but cannot author them, so a
 * captioned test source has to be made by hand. Captions travel inside the
 * video itself, one small SEI message in front of each picture (ATSC A/53
 * "GA94" user data); this writes those messages into an Annex B stream.
 *
 * The stream must have no B-frames: captions are attached in the order the
 * pictures are stored, and only without B-frames is that the display order.
 */

/** CEA-608 bytes carry odd parity in their top bit. */
const parity = (byte: number): number => {
  let ones = 0
  for (let bit = 0; bit < 7; bit++) ones += (byte >> bit) & 1
  return ones % 2 === 0 ? byte | 0x80 : byte & 0x7f
}

type Pair = [number, number]
const NOTHING: Pair = [0x00, 0x00]
// Channel 1 control codes for a pop-on caption: build it off screen, then swap it in.
const RESUME_CAPTION_LOADING: Pair = [0x14, 0x20]
const ERASE_NON_DISPLAYED: Pair = [0x14, 0x2e]
const ROW_15_COLUMN_0: Pair = [0x14, 0x70]
const END_OF_CAPTION: Pair = [0x14, 0x2f]

/** The byte pairs that put one line of text on screen, one pair per frame. Control codes are sent twice. */
function captionPairs(text: string): Pair[] {
  const pairs: Pair[] = [
    RESUME_CAPTION_LOADING,
    RESUME_CAPTION_LOADING,
    ERASE_NON_DISPLAYED,
    ERASE_NON_DISPLAYED,
    ROW_15_COLUMN_0,
    ROW_15_COLUMN_0
  ]
  for (let i = 0; i < text.length; i += 2) {
    pairs.push([text.charCodeAt(i), i + 1 < text.length ? text.charCodeAt(i + 1) : 0x00])
  }
  pairs.push(END_OF_CAPTION, END_OF_CAPTION)
  return pairs
}

/** RBSP bytes may not contain 00 00 0x (x ≤ 3): a 03 is slipped in after the two zeros. */
function escapeRbsp(payload: Buffer): Buffer {
  const out: number[] = []
  let zeros = 0
  for (const byte of payload) {
    if (zeros >= 2 && byte <= 3) {
      out.push(3)
      zeros = 0
    }
    out.push(byte)
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return Buffer.from(out)
}

/** At 30 fps each picture has both fields. At 60 fps they arrive on alternate pictures. */
function captionSei([first, second]: Pair, fields: 'both' | 'first' | 'second'): Buffer {
  const data = [
    ...(fields === 'second' ? [] : [0xfc, parity(first), parity(second)]),
    ...(fields === 'first' ? [] : [0xf9, 0x80, 0x80]) // field-two padding
  ]
  const userData = Buffer.from([
    0xb5, // country: United States
    0x00,
    0x31, // provider: ATSC
    ...Buffer.from('GA94'),
    0x03, // cc_data follows
    0xc0 | (data.length / 3),
    0xff,
    ...data,
    0xff
  ])
  // SEI: payload type 4 (registered ITU-T T.35 user data), its size, the payload, then the stop bit.
  const rbsp = Buffer.concat([Buffer.from([0x04, userData.length]), userData, Buffer.from([0x80])])
  return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x01, 0x06]), escapeRbsp(rbsp)])
}

/**
 * Returns the Annex B stream with captions added. `textAt(n)` is the line shown from second `n`
 * of the stream; lines must be upper-case ASCII and short enough to send within a second.
 */
export function addCaptions(annexB: Buffer, fps: number, textAt: (second: number) => string): Buffer {
  const parts: Buffer[] = []
  let copiedTo = 0
  let frame = 0
  let pending: Pair[] = []
  for (let i = 0; i + 4 < annexB.length; i++) {
    if (annexB[i] !== 0 || annexB[i + 1] !== 0) continue
    const short = annexB[i + 2] === 1
    const long = annexB[i + 2] === 0 && annexB[i + 3] === 1
    if (!short && !long) continue
    const header = i + (short ? 3 : 4)
    const type = annexB[header]! & 0x1f
    // A coded picture starts at a slice (1) or IDR slice (5) whose first macroblock is number 0.
    const startsPicture = (type === 1 || type === 5) && (annexB[header + 1]! & 0x80) !== 0
    if (startsPicture) {
      if (frame % fps === 0) pending = captionPairs(textAt(frame / fps))
      // Start the doubled-rate fixture on an empty field, as when joining a live stream.
      const fields = fps === 60 ? (frame % 2 === 0 ? 'second' : 'first') : 'both'
      const pair = fields === 'second' ? NOTHING : (pending.shift() ?? NOTHING)
      parts.push(annexB.subarray(copiedTo, i), captionSei(pair, fields))
      copiedTo = i
      frame++
    }
    i = header
  }
  parts.push(annexB.subarray(copiedTo))
  return Buffer.concat(parts)
}

// ----- making and reading captioned clips -----

const run = (
  cmd: string,
  args: string[],
  cwd?: string
): Promise<{ stdout: string; stderr: string; code: number }> =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { windowsHide: true, timeout: 120_000, maxBuffer: 64 << 20, cwd },
      (err, stdout, stderr) => resolve({ stdout, stderr, code: err ? 1 : 0 })
    )
  })

/** The line the test clip shows from second `n`. */
export const captionAt = (second: number): string => `COIL CC ${second}`

/**
 * A 640x360 H.264 + AAC clip whose video carries CEA-608 captions: a new line every second,
 * numbered, so a test can tell that captions arrived and that they are in step.
 */
export async function makeCaptionedClip(
  ffmpeg: string,
  dir: string,
  seconds = 120,
  fps: 30 | 60 = 30
): Promise<string> {
  const plain = join(dir, 'plain.h264')
  const captioned = join(dir, 'captioned.h264')
  // MP4, not MKV: a Matroska file made from a bare H.264 stream takes some ten seconds to start flowing
  // through the hub (measured), which says nothing about captions and slows every test.
  const file = join(dir, 'captioned.mp4')
  const quiet = ['-hide_banner', '-loglevel', 'error', '-y']
  const encoded = await run(ffmpeg, [
    ...quiet,
    ...['-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=${fps}`, '-t', String(seconds)],
    // No B-frames, so pictures are stored in the order they are shown (see the note at the top).
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-g', String(fps), '-pix_fmt', 'yuv420p'],
    ...['-f', 'h264', plain]
  ])
  if (encoded.code !== 0) throw new Error(`could not encode the caption test clip: ${encoded.stderr}`)
  writeFileSync(captioned, addCaptions(readFileSync(plain), fps, captionAt))
  const muxed = await run(ffmpeg, [
    ...quiet,
    ...['-fflags', '+genpts', '-r', String(fps), '-i', captioned],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', String(seconds)],
    ...['-c:v', 'copy', '-c:a', 'aac', '-ac', '2', file]
  ])
  if (muxed.code !== 0) throw new Error(`could not mux the caption test clip: ${muxed.stderr}`)
  return file
}

/**
 * The caption lines found in a recording's video, in order. Empty if it carries none.
 * Reads the first `seconds` of the file.
 */
export async function captionLinesOf(ffmpeg: string, file: string, seconds = 12): Promise<string[]> {
  // ffmpeg exposes embedded captions as a subtitle stream in one place only, the `movie` source, and
  // that reader loses its place in H.265 with closed GOPs: it printed 2 lines of 10 from a stream
  // whose every frame carried caption data (measured). So the pictures are decoded and re-encoded
  // as plain H.264 without B-frames first, which carries the captions across frame by frame, and
  // the reader is given that.
  const plain = `${file}.captions.mkv`
  const copied = await run(ffmpeg, [
    ...[
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      file,
      '-map',
      '0:v:0',
      '-t',
      String(seconds),
      '-an'
    ],
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', plain]
  ])
  if (copied.code !== 0) throw new Error(`could not read ${file}: ${copied.stderr}`)
  // The reader's argument is a filter option, so run from the file's folder and name the file plainly.
  const r = await run(
    ffmpeg,
    [
      // This fixture puts CC1 on the first field. At 60 fps the first frame of a recording can
      // contain only field-two padding. Auto selection then decodes the empty field forever.
      ...[
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-data_field',
        'first',
        '-i',
        `movie=${basename(plain)}[out0+subcc]`
      ],
      ...['-map', '0:s:0', '-f', 'srt', '-']
    ],
    dirname(plain)
  )
  if (r.code !== 0) throw new Error(`Cannot decode captions from ${basename(file)}: ${r.stderr.slice(-1500)}`)
  return r.stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/<[^>]+>|\{[^}]+\}/g, '').trim())
    .filter((line) => /^COIL CC \d+$/.test(line))
}
