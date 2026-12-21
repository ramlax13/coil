import { stat } from 'node:fs/promises'
import type { FileMedia } from '@coil/blocks'
import type { Diagnostic, PipelineDoc, RunPlan } from '@coil/schema'
import { parseProbe } from './probe'

export type CheckedFiles = ReadonlyMap<string, FileMedia & { stamp: string }>

// Read headers only. Do not chase a network reference embedded in a local playlist.
export const fileProbeArgs = (path: string) => [
  '-v',
  'error',
  '-protocol_whitelist',
  'file',
  '-show_entries',
  'format=format_name:stream=codec_type,codec_name,width,height:stream_tags=language:stream_disposition=attached_pic',
  '-of',
  'json',
  '-i',
  path
]

export function fileMedia(json: string): FileMedia | undefined {
  const info = JSON.parse(json) as {
    format?: { format_name?: string }
    streams?: { codec_type?: string; disposition?: { attached_pic?: number } }[]
  }
  // The source maps 0:v:0. Cover art on an audio recording is not a program.
  const first = info.streams?.find((s) => s.codec_type === 'video')
  if (!first || first.disposition?.attached_pic) return undefined
  const source = parseProbe(json)
  if (!source.video) return undefined
  return {
    transportStream: info.format?.format_name === 'mpegts',
    audio: source.audio.map(({ language }) => ({ language }))
  }
}

async function fileStamp(path: string) {
  const s = await stat(path)
  if (!s.isFile()) return undefined
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/')
}

/** A slate render or hardware test can take seconds. Check again before changing the hub. */
export async function filesUnchanged(files: CheckedFiles) {
  for (const [path, checked] of files)
    if ((await fileStamp(path).catch(() => undefined)) !== checked.stamp) return false
  return true
}

/** Only inspect connected file inputs. Reuse the current plan's header for an unchanged
 * file and keep candidate information separate until reconciliation succeeds. */
export async function checkFiles(
  doc: PipelineDoc,
  plan: RunPlan,
  current: CheckedFiles,
  probe: (args: string[]) => Promise<string>
) {
  const files = new Map<string, FileMedia & { stamp: string }>()
  const diagnostics: Diagnostic[] = []
  const active = new Set(plan.workers.filter((w) => w.kind === 'source').flatMap((w) => w.nodeIds))
  for (const n of doc.nodes) {
    if (n.type !== 'input.file' || !active.has(n.id) || typeof n.config.path !== 'string') continue
    const path = n.config.path.trim()
    if (files.has(path)) continue
    const error = (code: string, message: string) =>
      diagnostics.push({ severity: 'error', code, nodeId: n.id, field: 'path', message })
    const stamp = await fileStamp(path).catch(() => undefined)
    if (!stamp) {
      error('preflight.fileMissing', 'Recording not found or not readable. Check the file path.')
      continue
    }
    const cached = current.get(path)
    if (cached?.stamp === stamp) {
      files.set(path, cached)
      continue
    }
    try {
      const media = fileMedia(await probe(fileProbeArgs(path)))
      if (!media) error('file.noPicture', 'No video track was found. Choose a recording with a picture.')
      else if ((await fileStamp(path)) !== stamp)
        error('file.changing', 'The recording changed while it was checked. Choose a finished copy.')
      else files.set(path, { ...media, stamp })
    } catch {
      // Probe errors may contain paths, metadata and URLs supplied by a recording.
      error(
        'file.unreadable',
        'FFprobe could not read the video. Check the file and the FFprobe installation.'
      )
    }
  }
  return { files, diagnostics }
}
