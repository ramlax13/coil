import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { binaries } from './harness'

// The same one-second pulse repeats every three seconds on an 8x8 picture
// sample and on the level of the existing tone. Keep the tone audible throughout.
export const videoPulse = "drawbox=x=68:y=28:w=16:h=16:color=lime:t=fill:enable='lt(mod(t,3),1)'"
export const audioPulse = "aeval='val(0)*if(lt(mod(t,3),1),1,0.25)'"

// Regression bound for this synthetic lab, including picture cadence and
// 10 ms level windows. Operators must set their own delivery tolerances.
export const maxOffsetMs = 100

export function checkAlignment(sync: ReturnType<typeof alignment> | undefined, path: string) {
  if (!sync) throw Error('Missing alignment measurement for ' + path)
  if (sync.minMs < -maxOffsetMs || sync.maxMs > maxOffsetMs)
    throw Error(`${path} audio offset outside ±${maxOffsetMs} ms (${sync.minMs} to ${sync.maxMs} ms)`)
}

interface Point {
  ms: number
  high: boolean
}

// Require two successive samples in the new state. Single-frame compression
// noise or the decoder joining halfway through a frame is not a pulse.
function edges(samples: Point[]) {
  return samples.filter(
    (p, i) =>
      i >= 2 &&
      samples[i - 2]!.high !== p.high &&
      samples[i - 1]!.high !== p.high &&
      samples[i + 1]?.high === p.high
  )
}

/** Signed audio PTS minus picture PTS. Only compare transitions of the same
 * polarity. The period limits the unambiguous range to less than 1.5 seconds. */
export function alignment(video: Point[], audio: Point[]) {
  const sound = edges(audio)
  const picture = edges(video)
  const offsets: number[] = []
  let previous: Point | undefined
  for (const p of picture) {
    const candidates = sound.filter((a) => a.high === p.high && Math.abs(a.ms - p.ms) < 1500)
    // A window can start or end between matching markers.
    if (!candidates.length && (p === picture[0] || p === picture.at(-1))) continue
    const match = candidates[0]
    if (candidates.length !== 1 || !match) throw Error('Ambiguous reference markers')
    if (previous && (previous.high === match.high || sound[sound.indexOf(previous) + 1] !== match))
      throw Error('Mismatched reference sequence')
    previous = match
    offsets.push(match.ms - p.ms)
  }
  if (offsets.length < 2) throw Error('Too few matching picture and sound markers')
  offsets.sort((a, b) => a - b)
  return { markers: offsets.length, minMs: offsets[0]!, maxMs: offsets.at(-1)! }
}

/** Read only the two selected filter measurements. Never echo stderr, which
 * can also contain paths or credentials. Measure PTS, independently of when
 * the wall clock saw the decoder process deliver its picture and PCM pipes. */
export async function measureSync(input: string[], live = false) {
  const { stderr } = await promisify(execFile)(
    binaries.ffmpeg!,
    [
      '-hide_banner',
      '-nostdin',
      '-nostats',
      '-loglevel',
      'info',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      ...input,
      ...(live ? ['-t', '6'] : []),
      '-vf',
      'crop=8:8:72:32,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG',
      '-af',
      'asetnsamples=n=480:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level',
      '-f',
      'null',
      '-'
    ],
    { windowsHide: true, timeout: 20000, maxBuffer: 3 << 20 }
  ).catch(() => {
    throw Error('Could not decode the alignment markers')
  })
  const video: Point[] = [],
    audio: Point[] = []
  let pictureMs = NaN,
    soundMs = NaN
  for (const line of stderr.split(/\r?\n/)) {
    const tag = line.match(/\[Parsed_(a?)metadata_\d+ @ [^\]]+\]\s+(.*)/)
    if (!tag) continue
    const data = tag[2]!
    const t = data.match(/pts_time:\s*(\S+)/)
    if (t) {
      const ms = Math.round(1000 * Number(t[1]))
      if (tag[1]) soundMs = ms
      else pictureMs = ms
    } else if (data.startsWith('lavfi.signalstats.YAVG=') && Number.isFinite(pictureMs)) {
      video.push({ ms: pictureMs, high: Number(data.split('=')[1]) > 115 })
      pictureMs = NaN
    } else if (data.startsWith('lavfi.astats.Overall.RMS_level=') && Number.isFinite(soundMs)) {
      audio.push({ ms: soundMs, high: Number(data.split('=')[1]) > -29 })
      soundMs = NaN
    }
  }
  return alignment(video, audio)
}
