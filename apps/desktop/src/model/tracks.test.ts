import { describe, expect, it } from 'vitest'
import { fileInput, rtmpOutput, udpInput } from '@coil/blocks'
import type { SourceAudioTrack } from '@coil/schema'
import { fieldsOf } from './fields'
import { chosenOrder, describeTrack, describeVideo, picksOf, toggleTrack, trackNotes } from './tracks'

const tracks: SourceAudioTrack[] = [
  { position: 1, codec: 'aac', channels: 2, layout: 'stereo', sampleRate: 48000, language: 'eng' },
  { position: 2, codec: 'aac', channels: 2, sampleRate: 48000, language: 'spa' },
  { position: 3, codec: 'ac3', channels: 6, layout: '5.1(side)', sampleRate: 48000, language: 'eng' },
  { position: 4, codec: 'mp2', channels: 1 }
]
const [eng, spa, surround, mono] = tracks as [
  SourceAudioTrack,
  SourceAudioTrack,
  SourceAudioTrack,
  SourceAudioTrack
]
const order = (value: unknown) => Object.fromEntries(chosenOrder(value, tracks))

describe('track picker', () => {
  it('is offered on the track field of inputs that can be asked, and nowhere else', () => {
    const kind = (block: typeof fileInput | typeof udpInput | typeof rtmpOutput, key: string) =>
      fieldsOf(block).find((f) => f.key === key)?.kind
    expect(kind(fileInput, 'audioTracks')).toBe('tracks')
    expect(kind(udpInput, 'audioTracks')).toBe('tracks')
    expect(kind(rtmpOutput, 'audioTrack')).toBe('number')
  })

  it('reads the field the way the engine will, and treats an empty one as the default', () => {
    expect(picksOf(' 2 , SPA ')).toEqual([{ index: 2 }, { language: 'spa' }])
    expect(picksOf(undefined)).toEqual([{ index: 1 }])
    expect(picksOf('')).toEqual([{ index: 1 }])
    // Half-typed text must not break the form.
    expect(picksOf('2,')).toEqual([{ index: 2 }])
  })

  it('shows where each chosen track lands in the stream', () => {
    expect(order('1')).toEqual({ 1: 1 })
    expect(order('2, 1')).toEqual({ 2: 1, 1: 2 })
    expect(order('spa, 4')).toEqual({ 2: 1, 4: 2 })
    // A language on two tracks brings in both, so what follows it is pushed back.
    expect(order('eng, 2')).toEqual({ 1: 1, 3: 2, 2: 3 })
  })

  it('adds a clicked track at the end and takes a chosen one out, by number', () => {
    expect(toggleTrack('1', spa)).toBe('1, 2')
    expect(toggleTrack('1, 2', eng)).toBe('2')
    expect(toggleTrack(undefined, surround)).toBe('1, 3')
    // Chosen by language: clicking it removes that entry.
    expect(toggleTrack('spa, 4', spa)).toBe('4')
    expect(toggleTrack('spa, 4', mono)).toBe('spa')
  })

  it('never empties the list: an input brings in at least one track', () => {
    expect(toggleTrack('2', spa)).toBe('2')
  })

  it('says what the source cannot give before the pipeline is started', () => {
    expect(trackNotes('1, 2', tracks)).toEqual([])
    expect(trackNotes('5', tracks)).toEqual(['This source has no audio track 5; it has 4.'])
    expect(trackNotes('deu', tracks)).toEqual(['No audio track of this source is labelled "deu".'])
    expect(trackNotes('eng', tracks)[0]).toMatch(/^2 tracks are labelled "eng"/)
    expect(trackNotes('2', [eng])).toEqual(['This source has no audio track 2; it has one.'])
  })

  it('describes tracks in plain terms', () => {
    expect(describeTrack(eng)).toBe('AAC · stereo · 48 kHz')
    expect(describeTrack(spa)).toBe('AAC · stereo · 48 kHz')
    expect(describeTrack(surround)).toBe('Dolby Digital · 5.1 · 48 kHz')
    expect(describeTrack(mono)).toBe('MPEG audio · mono')
    expect(describeVideo({ codec: 'hevc', width: 3840, height: 2160, fps: 59.94 })).toBe(
      'H.265 · 3840×2160 · 59.94 fps'
    )
  })
})
