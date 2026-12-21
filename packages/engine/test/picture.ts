import { spawn } from 'node:child_process'
import type { Socket } from 'node:dgram'
import { binaries, waitFor } from './harness'
import { identifyTone, ToneContinuity } from './tone'
import type { Platform } from './harness'

type Colour = 'red' | 'blue' | 'other'
type Pixel = [number, number, number]
const side = 8
// The left tile identifies the feed, and the right tile flashes green twice per second.
const width = 3 * side
const frameBytes = width * side * 3
const halfSecond = 8000 // 8 kHz, 16-bit mono

/**
 * Leave a real decoder connected through the cut. A freshly connected decoder can start on an
 * earlier cached keyframe. Watching one continuously also catches a stuck or disconnected player.
 */
function decoder(input: string[], udp?: Socket) {
  const child = spawn(
    binaries.ffmpeg!,
    [
      '-hide_banner',
      '-loglevel',
      'quiet',
      '-nostats',
      '-nostdin',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-analyzeduration',
      '500000',
      '-probesize',
      '250000',
      ...input,
      '-map',
      '0:v:0',
      '-an',
      '-vf',
      `crop=${width}:${side}:32:32`,
      '-fps_mode',
      'passthrough',
      '-pix_fmt',
      'rgb24',
      '-threads',
      '1',
      '-f',
      'rawvideo',
      '-flush_packets',
      '1',
      'pipe:1',
      // Separate raw pipes keep the two clocks independently observable. Silence ffmpeg logs
      // because the second pipe carries only PCM, even with a new decoder joining mid-GOP.
      '-map',
      '0:a:0',
      '-vn',
      '-ac',
      '1',
      '-ar',
      '8000',
      '-f',
      's16le',
      '-flush_packets',
      '1',
      'pipe:2'
    ],
    { windowsHide: true, stdio: 'pipe' }
  )
  let error = ''
  let closed = false
  const done = new Promise<void>((resolve) => {
    child.once('close', () => {
      closed = true
      resolve()
    })
    child.once('error', () => {
      error = 'decoder failed to start'
      resolve()
    })
  })
  let pcm: Buffer = Buffer.alloc(0)
  const continuity = new ToneContinuity()
  let joined = false
  const audio = { tone: 0, windows: 0, consecutive: 0, since: 0, last: 0, peakGapMs: 0 }
  child.stderr.on('data', (chunk: Buffer) => {
    pcm = Buffer.concat([pcm, chunk])
    while (pcm.length >= halfSecond) {
      const window = pcm.subarray(0, halfSecond)
      const tone = identifyTone(window) || 0
      if (joined) continuity.add(window)
      pcm = pcm.subarray(halfSecond)
      const now = performance.now()
      if (audio.windows) audio.peakGapMs = Math.max(audio.peakGapMs, Math.round(now - audio.last))
      if (tone !== audio.tone || !audio.windows) {
        audio.tone = tone
        audio.since = now
        audio.consecutive = 0
      }
      audio.windows++
      audio.consecutive++
      // Ignore only decoder priming. Once joined, track every subsequent window,
      // even if the note later disappears or the feed changes.
      if (tone && audio.consecutive >= 2) joined = true
      audio.last = now
    }
  })
  child.stdin.on('error', () => {
    error = 'decoder input closed'
  })
  const receive = (chunk: Buffer) => {
    if (!child.stdin.writable || child.stdin.writableLength > 2 * 1024 * 1024) {
      error = 'UDP decoder could not keep up'
      child.kill('SIGKILL')
      return
    }
    child.stdin.write(chunk)
  }
  udp?.on('message', receive)
  let pending: Buffer = Buffer.alloc(0)
  let colour: Colour = 'other'
  let consecutive = 0
  let last = 0
  let since = 0
  let peakGapMs = 0
  let green = false
  let pulses = 0
  let lastPulse = 0
  let peakPulseGapMs = 0
  let pixel: Pixel = [0, 0, 0]
  let decoded = 0
  child.stdout.on('data', (chunk: Buffer) => {
    const bytes = Buffer.concat([pending, chunk])
    let pos = 0
    for (; pos + frameBytes <= bytes.length; pos += frameBytes) {
      pixel = [0, 0, 0]
      let flash = 0
      for (let y = 0; y < side; y++) {
        const row = pos + y * width * 3
        for (let at = row; at < row + side * 3; at += 3) {
          pixel[0] += bytes[at]!
          pixel[1] += bytes[at + 1]!
          pixel[2] += bytes[at + 2]!
          flash += bytes[at + 2 * side * 3 + 1]!
        }
      }
      pixel = pixel.map((v) => Math.round(v / (side * side))) as Pixel
      const [r, g, b] = pixel
      const next: Colour =
        r >= 170 && g < 90 && b < 90 ? 'red' : b >= 170 && r < 90 && g < 90 ? 'blue' : 'other'
      const at = performance.now()
      const illuminated = flash > 170 * side * side
      if (illuminated !== green || !decoded) {
        if (decoded) {
          pulses++
          peakPulseGapMs = Math.max(peakPulseGapMs, Math.round(at - lastPulse))
        }
        green = illuminated
        lastPulse = at
      }
      if (decoded) peakGapMs = Math.max(peakGapMs, Math.round(at - last))
      if (next !== colour || !decoded) {
        since = at
        consecutive = 0
      }
      colour = next
      consecutive++
      decoded++
      last = at
    }
    pending = bytes.subarray(pos)
  })
  return {
    pid: child.pid,
    reading: () => ({
      colour,
      pixel,
      decoded,
      consecutive,
      since,
      last,
      peakGapMs,
      closed,
      error,
      pulses,
      lastPulse,
      peakPulseGapMs,
      audio: { ...audio, peakQuietMs: continuity.peakQuietMs, lastDbfs: continuity.lastDbfs }
    }),
    close: async () => {
      udp?.off('message', receive)
      if (!closed) child.kill('SIGKILL')
      await done
    }
  }
}

export function monitorPictures(receiver: Platform, socket: Socket) {
  const channels = {
    rtmp: decoder(receiver.reading('rtmp')),
    srt: decoder(receiver.reading('srt')),
    udp: decoder(['-f', 'mpegts', '-i', 'pipe:0'], socket)
  }
  const readings = () => ({
    rtmp: channels.rtmp.reading(),
    srt: channels.srt.reading(),
    udp: channels.udp.reading()
  })
  return {
    readings,
    get pids() {
      return Object.values(channels).map((d) => d.pid)
    },
    // Used only after a deliberate receiver outage. Leave the two peer decoders connected.
    async reconnectSrt() {
      await channels.srt.close()
      channels.srt = decoder(receiver.reading('srt'))
    },
    async expectTone(expected: number) {
      try {
        await waitFor(
          'steady decoded tone on all receivers',
          () =>
            Object.values(readings()).every(
              ({ audio, closed }) =>
                !closed &&
                audio.tone === expected &&
                audio.consecutive >= 2 &&
                performance.now() - audio.last < 1200
            ),
          10000,
          50
        )
      } catch {
        throw new Error(`Expected ${expected} Hz on all receivers: ${JSON.stringify(readings())}`)
      }
      return readings()
    },
    async expectPicture(expected: 'red' | 'blue', ms = 7000) {
      try {
        await waitFor(
          'all receivers showing ' + expected,
          () => {
            const states = Object.values(readings())
            if (states.some((s) => s.closed)) throw new Error('A decoder disconnected')
            return states.every(
              (s) => s.colour === expected && s.consecutive >= 12 && performance.now() - s.last < 500
            )
          },
          ms,
          50
        )
      } catch {
        throw new Error(
          `Expected ${expected} for 12 consecutive frames on all receivers: ${JSON.stringify(readings())}`
        )
      }
      return readings()
    },
    async close() {
      await Promise.all(Object.values(channels).map((c) => c.close()))
    }
  }
}
