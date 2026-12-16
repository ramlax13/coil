import { captureInput, screenInput } from './capture'
import type { BlockDef } from './define'
import { encodeBlock } from './encode'
import {
  audioChannelsFilter,
  audioDelayFilter,
  audioLevelFilter,
  clockFilter,
  colorFilter,
  colorSpaceFilter,
  cropFilter,
  deinterlaceFilter,
  imageFilter,
  loudnessFilter,
  lutFilter,
  rotateFilter,
  textFilter
} from './filters'
import {
  fileInput,
  rtmpListenInput,
  srtCallerInput,
  srtListenInput,
  testPatternInput,
  udpInput,
  urlInput
} from './inputs'
import {
  hlsOutput,
  recordOutput,
  rtmpOutput,
  rtspOutput,
  srtListenOutput,
  srtOutput,
  udpOutput
} from './outputs'
import { failoverSwitch } from './switches'
import { streamAlarm } from './watch'

export * from './capture'
export * from './define'
export { AUDIO_SAMPLE_RATE, DEFAULT_SLATE_TEXT, encodeBlock, videoEncoder } from './encode'
export {
  deviceFieldsOf,
  filterPath,
  filterValue,
  fpsRational,
  gopFrames,
  parseSourceTracks,
  pathFieldsOf
} from './fields'
export type { TrackPick } from './fields'
export * from './filters'
export { buildGraph } from './graph'
export * from './inputs'
export * from './outputs'
export * from './switches'
export * from './watch'

/**
 * Every block type the app knows, in the order the palette lists them. Adding a block means
 * adding one definition and listing it here.
 */
export const blocks: readonly BlockDef[] = [
  rtmpListenInput,
  srtListenInput,
  fileInput,
  urlInput,
  srtCallerInput,
  udpInput,
  captureInput,
  screenInput,
  testPatternInput,

  failoverSwitch,

  cropFilter,
  rotateFilter,
  deinterlaceFilter,
  imageFilter,
  textFilter,
  clockFilter,
  colorFilter,
  colorSpaceFilter,
  lutFilter,
  audioLevelFilter,
  loudnessFilter,
  audioDelayFilter,
  audioChannelsFilter,

  encodeBlock,

  rtmpOutput,
  srtOutput,
  srtListenOutput,
  rtspOutput,
  udpOutput,
  hlsOutput,
  recordOutput,
  streamAlarm
]

const byType = new Map(blocks.map((b) => [b.type, b]))

export const getBlock = (type: string): BlockDef | undefined => byType.get(type)
