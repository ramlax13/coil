import { execFile } from 'node:child_process'
import type { CaptureDevices } from '@coil/schema'

/**
 * Cameras, capture cards and audio inputs on this computer, as ffmpeg's DirectShow support lists
 * them: the names a capture input takes.
 *
 * ffmpeg prints the list while failing to open a device called "dummy":
 *   [dshow @ …] "Integrated Webcam" (video)
 *   [dshow @ …]   Alternative name "@device_pnp_…"
 *   [dshow @ …] "Microphone (USB Audio)" (audio)
 *   [dshow @ …] "Some Virtual Camera" (none)
 * A device whose kind it could not tell ("none") may be either, so it is offered as both.
 */
export function parseDshowDevices(log: string): { video: string[]; audio: string[] } {
  const video = new Set<string>()
  const audio = new Set<string>()
  for (const line of log.split(/\r?\n/)) {
    const m = /^\[dshow @ [^\]]+\]\s+"(.+)"\s+\((video|audio|none)\)\s*$/.exec(line)
    if (!m) continue
    const [, name, kind] = m as unknown as [string, string, 'video' | 'audio' | 'none']
    if (kind !== 'audio') video.add(name)
    if (kind !== 'video') audio.add(name)
  }
  return { video: [...video], audio: [...audio] }
}

const REMEMBER_MS = 5_000
let remembered: { ffmpeg: string; at: number; list: Promise<CaptureDevices> } | undefined

/**
 * Ask ffmpeg what can be captured here. Never throws: an unsupported system is an answer.
 * The answer is kept for a few seconds: the editor checks a pipeline on every edit, and a device
 * list does not change that fast.
 */
export function listCaptureDevices(ffmpeg: string | undefined, now = Date.now()): Promise<CaptureDevices> {
  const none: CaptureDevices = { supported: false, video: [], audio: [] }
  if (!ffmpeg || process.platform !== 'win32') return Promise.resolve(none)
  if (remembered?.ffmpeg === ffmpeg && now - remembered.at < REMEMBER_MS) return remembered.list
  const list = askFfmpeg(ffmpeg, none)
  remembered = { ffmpeg, at: now, list }
  return list
}

function askFfmpeg(ffmpeg: string, none: CaptureDevices): Promise<CaptureDevices> {
  return new Promise((resolve) => {
    execFile(
      ffmpeg,
      ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
      { windowsHide: true, timeout: 15_000, maxBuffer: 4 << 20 },
      // It always "fails": there is no device called dummy. The list is in what it said.
      (_err, _stdout, stderr) => {
        if (/Unknown input format|not found/i.test(stderr) && !/\[dshow @/.test(stderr)) return resolve(none)
        resolve({ supported: true, ...parseDshowDevices(stderr) })
      }
    )
  })
}
