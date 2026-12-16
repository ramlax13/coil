import { parseSourceTracks } from '@coil/blocks'
import type { TrackPick } from '@coil/blocks'
import type { SourceAudioTrack, SourceProbe } from '@coil/schema'

/**
 * Pure logic behind the track picker: how the text in an input's "Audio tracks"
 * field relates to the tracks its source was found to hold.
 */

/** The entries of an "Audio tracks" field. Tolerant of half-typed text; an empty field means the default. */
export function picksOf(value: unknown): TrackPick[] {
  const text = typeof value === 'string' && value.trim() ? value : '1'
  return parseSourceTracks(text).filter((p) => ('index' in p ? p.index > 0 : p.language !== ''))
}

const matches = (pick: TrackPick, track: SourceAudioTrack): boolean =>
  'index' in pick ? pick.index === track.position : pick.language === track.language

const write = (picks: TrackPick[]): string =>
  picks.map((p) => ('index' in p ? String(p.index) : p.language)).join(', ')

/**
 * Where each chosen track lands in the stream: source position → 1 for the first track brought in,
 * 2 for the second, and so on. A language entry that labels several tracks brings in all of them.
 */
export function chosenOrder(value: unknown, tracks: readonly SourceAudioTrack[]): Map<number, number> {
  const order = new Map<number, number>()
  let next = 1
  for (const pick of picksOf(value)) {
    for (const track of tracks) {
      if (!matches(pick, track)) continue
      if (!order.has(track.position)) order.set(track.position, next)
      next++
    }
  }
  return order
}

/**
 * The field's text after clicking a track: added at the end if it was not chosen, removed if it was.
 * The last track cannot be removed, since an input always brings in at least one.
 */
export function toggleTrack(value: unknown, track: SourceAudioTrack): string {
  const picks = picksOf(value)
  if (!picks.some((p) => matches(p, track))) return write([...picks, { index: track.position }])
  const rest = picks.filter((p) => !matches(p, track))
  return write(rest.length > 0 ? rest : picks)
}

/** The field's text for taking this track alone. */
export const onlyTrack = (track: SourceAudioTrack): string => String(track.position)

/** Things about the current choice the user should know before starting: entries the source cannot satisfy. */
export function trackNotes(value: unknown, tracks: readonly SourceAudioTrack[]): string[] {
  const notes: string[] = []
  for (const pick of picksOf(value)) {
    const found = tracks.filter((t) => matches(pick, t)).length
    if ('index' in pick) {
      if (found === 0) {
        notes.push(
          `This source has no audio track ${pick.index}; it has ${tracks.length === 1 ? 'one' : tracks.length}.`
        )
      }
    } else if (found === 0) {
      notes.push(`No audio track of this source is labelled "${pick.language}".`)
    } else if (found > 1) {
      notes.push(
        `${found} tracks are labelled "${pick.language}", and all of them would be brought in. Pick by number instead.`
      )
    }
  }
  return notes
}

const CODEC_NAMES: Record<string, string> = {
  aac: 'AAC',
  ac3: 'Dolby Digital',
  eac3: 'Dolby Digital Plus',
  mp2: 'MPEG audio',
  mp3: 'MP3',
  opus: 'Opus',
  h264: 'H.264',
  hevc: 'H.265',
  mpeg2video: 'MPEG-2',
  av1: 'AV1'
}
const codecName = (codec: string): string => CODEC_NAMES[codec] ?? codec.toUpperCase()

const channelsText = (track: SourceAudioTrack): string | undefined => {
  // ffmpeg adds how the surrounds are placed, as in 5.1(side). Nobody choosing a track needs that.
  if (track.layout) return track.layout.replace(/[(].*$/, '')
  if (track.channels === 1) return 'mono'
  if (track.channels === 2) return 'stereo'
  return track.channels ? `${track.channels} channels` : undefined
}

/** One line about a track: `AAC · stereo · 48 kHz`. */
export const describeTrack = (track: SourceAudioTrack): string =>
  [
    codecName(track.codec),
    channelsText(track),
    track.sampleRate ? `${track.sampleRate / 1000} kHz` : undefined
  ]
    .filter(Boolean)
    .join(' · ')

/** One line about the picture: `H.264 · 1920×1080 · 29.97 fps`. */
export const describeVideo = (video: NonNullable<SourceProbe['video']>): string =>
  [codecName(video.codec), `${video.width}×${video.height}`, video.fps ? `${video.fps} fps` : undefined]
    .filter(Boolean)
    .join(' · ')
