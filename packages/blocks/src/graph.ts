import type { Arg } from '@coil/schema'
import type { FilterStep } from './define'

export interface VideoGraphOptions {
  /** Filters that fit whatever picture arrives to the encoder's output size. */
  fit: string[]
  /** The filter that converts to the output frame rate. */
  rate: string
  /** Filters that close the chain (pixel format). */
  finish: string[]
}

export interface BuiltGraph {
  /** Extra ffmpeg inputs (overlaid pictures). They follow the main `-i`, which is input 0. */
  inputs: Arg[]
  /** `-vf …`, or `-filter_complex … -map …` when another picture is composited in. */
  video: Arg[]
  /** `-af …`. Applies to every audio track alike. */
  audio: Arg[]
  needs: string[]
}

/**
 * Turn the filter blocks in front of an encoder into that encoder's filter arguments.
 *
 * The blocks run in the order they are connected. The picture is fitted to the output size
 * (and frame rate) just before the first block that draws in output pixels, so a logo set to
 * "10% of the width" is 10% of what viewers get, whatever the source sends. If a later block
 * changes the picture's shape, it is fitted once more at the end: an encoder's output format
 * never varies.
 */
export function buildGraph(
  steps: readonly FilterStep[],
  video: VideoGraphOptions,
  audioTail: readonly string[],
  audioTracks = 1
): BuiltGraph {
  const inputs: Arg[] = []
  const segments: string[] = []
  const needs = new Set<string>()
  const audio: string[] = []

  let head = '[0:v]'
  let chain: string[] = []
  let fitted = false
  let rated = false
  const fit = () => {
    chain.push(...video.fit)
    if (!rated) chain.push(video.rate)
    fitted = true
    rated = true
  }

  for (const step of steps) {
    for (const need of step.needs ?? []) needs.add(need)
    audio.push(...(step.audio ?? []))
    if (step.space === 'frame' && !fitted) fit()
    chain.push(...(step.video ?? []))
    if (step.overlay) {
      // Input 0 is the stream; overlaid pictures are inputs 1, 2, … in the order they appear.
      const n = segments.length / 2 + 1
      inputs.push(...step.overlay.input)
      segments.push(`${head}${chain.join(',') || 'null'}[base${n}]`)
      segments.push(`[${n}:v]${step.overlay.prepare.join(',') || 'null'}[over${n}]`)
      head = `[base${n}][over${n}]`
      chain = [step.overlay.place]
      needs.add('filter:overlay')
    }
    if (step.reshapes) fitted = false
  }
  if (!fitted) fit()
  chain.push(...video.finish)

  const audioChain = [...audio, ...audioTail]
  // One track is optional, so a source with no sound still encodes. Several are each required: the
  // encoder's output, like its slate, must always carry exactly the tracks it was planned for.
  const audioMaps =
    audioTracks > 1
      ? Array.from({ length: audioTracks }, (_, i) => ['-map', `0:a:${i}`]).flat()
      : ['-map', '0:a:0?']
  return {
    inputs,
    video:
      segments.length === 0
        ? // Always name the picture. Left to choose, ffmpeg skips one whose size it has not read yet, which
          // is any MPEG-TS stream joined between keyframes, and encodes the sound alone.
          ['-map', '0:v:0', ...audioMaps, '-vf', chain.join(',')]
        : [
            '-filter_complex',
            [...segments, `${head}${chain.join(',')}[vout]`].join(';'),
            '-map',
            '[vout]',
            ...audioMaps
          ],
    audio: audioChain.length > 0 ? ['-af', audioChain.join(',')] : [],
    needs: [...needs].sort()
  }
}
