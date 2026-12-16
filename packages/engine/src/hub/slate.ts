import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_SLATE_TEXT, filterValue, fpsRational } from '@coil/blocks'
import type { SlateSpec } from '@coil/schema'

const SLATE_SECONDS = 4
const SLATE_VERSION = 2
const BACKGROUND = '0x1e293b'

/** A slate with the user's own text or picture gets a name of its own; the standard one keeps its old name. */
const customTag = (s: SlateSpec): string => {
  if (s.text === undefined && s.image === undefined) return ''
  const digest = createHash('sha256')
    .update(JSON.stringify([s.text ?? null, s.image ?? null]))
    .digest('hex')
  return `-c${digest.slice(0, 10)}`
}

export const slateFileName = (s: SlateSpec): string =>
  `slate-v${SLATE_VERSION}-${s.videoCodec}-${s.width}x${s.height}-${s.fps}fps-${s.sampleRate}hz` +
  `${s.audioTracks ? `-${s.audioTracks}a` : ''}${customTag(s)}.mp4`

/**
 * ffmpeg arguments that render a short looping clip in exactly the given stream format: the user's
 * picture if they chose one, otherwise a plain card with a line of text.
 */
export function slateArgs(spec: SlateSpec, outFile: string, withText: boolean): string[] {
  const { width: w, height: h } = spec
  const rate = fpsRational(spec.fps)
  const tracks = spec.audioTracks ?? 1
  const text = spec.text ?? DEFAULT_SLATE_TEXT
  // A tenth of the height, or smaller if the line would not fit the width at that size.
  const fontSize = Math.round(Math.min(h / 10, (w * 0.9) / (0.6 * Math.max(text.length, 1))))
  const card =
    `color=c=${BACKGROUND}:s=${w}x${h}:r=${rate}` +
    (withText
      ? `,drawtext=text=${filterValue(text)}:expansion=none:font=Arial:fontcolor=white:` +
        `fontsize=${fontSize}:x=(w-tw)/2:y=(h-th)/2`
      : '')
  // The whole picture, centred, on the card's colour wherever its shape differs from the frame's.
  const fitPicture =
    `scale=${w}:${h}:force_original_aspect_ratio=decrease,` +
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${BACKGROUND},setsar=1`
  return [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...(spec.image ? ['-loop', '1', '-framerate', rate, '-i', spec.image] : ['-f', 'lavfi', '-i', card]),
    ...['-f', 'lavfi', '-i', `anullsrc=r=${spec.sampleRate}:cl=stereo`],
    ...(spec.image ? ['-vf', fitPicture] : []),
    // One silent track for each audio track the stage emits.
    ...(tracks > 1
      ? ['-map', '0:v:0', ...Array.from({ length: tracks }, () => ['-map', '1:a:0']).flat()]
      : []),
    ...['-t', String(SLATE_SECONDS)],
    // Always the software encoder: a four-second clip is not worth depending on a GPU for.
    ...(spec.videoCodec === 'hevc'
      ? ['-c:v', 'libx265', '-tag:v', 'hvc1', '-x265-params', 'log-level=error']
      : ['-c:v', 'libx264']),
    ...['-pix_fmt', 'yuv420p', '-g', String(Math.round(spec.fps))],
    ...['-c:a', 'aac', '-ar', String(spec.sampleRate), '-ac', '2'],
    ...['-shortest', '-f', 'mp4', outFile]
  ]
}

const run = (cmd: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 60_000 }, (err, _stdout, stderr) =>
      err ? reject(new Error(stderr.trim() || err.message)) : resolve()
    )
  })

/**
 * Make sure a fallback slate exists for a stage format and return its path.
 *
 * The slate must match the stage's output exactly. If the hub fell back to a
 * clip in another resolution, every platform downstream would see a format
 * change mid-stream whenever an encoder restarted.
 */
export function ensureSlate(spec: SlateSpec, dir: string, ffmpeg: string): Promise<string> {
  const file = join(dir, slateFileName(spec))
  // Two encoders with the same output format share one slate. Started together, both ask for it at
  // once: the second waits for the first render rather than racing it to the same file.
  let pending = rendering.get(file)
  if (!pending) {
    pending = renderSlate(spec, dir, file, ffmpeg).finally(() => rendering.delete(file))
    rendering.set(file, pending)
  }
  return pending
}

const rendering = new Map<string, Promise<string>>()

/** A slate made from a picture is out of date once that picture file has been replaced. */
function upToDate(spec: SlateSpec, file: string): boolean {
  if (!existsSync(file)) return false
  if (!spec.image) return true
  try {
    return statSync(spec.image).mtimeMs <= statSync(file).mtimeMs
  } catch {
    // The picture is gone. Whatever was rendered from it is still the best slate there is.
    return true
  }
}

async function renderSlate(spec: SlateSpec, dir: string, file: string, ffmpeg: string): Promise<string> {
  mkdirSync(dir, { recursive: true })
  if (upToDate(spec, file)) return file
  // Render to a temp name so a crash mid-render never leaves a truncated slate behind.
  const tmp = join(dir, `.${process.pid}-${slateFileName(spec)}`)
  try {
    try {
      await run(ffmpeg, slateArgs(spec, tmp, true))
    } catch (err) {
      // A picture that cannot be read has no stand-in: say so rather than show something else.
      if (spec.image) {
        throw new Error(
          `Could not make the fallback slate from ${spec.image}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
      // drawtext needs a usable font setup. A plain slate is better than no slate.
      await run(ffmpeg, slateArgs(spec, tmp, false))
    }
    try {
      renameSync(tmp, file)
    } catch (err) {
      // The hub may hold the previous file open. That slate stays in use until the next start.
      if (!existsSync(file)) throw err
    }
  } finally {
    rmSync(tmp, { force: true })
  }
  return file
}
