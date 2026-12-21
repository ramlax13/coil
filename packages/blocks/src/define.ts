import type { z } from 'zod'
import type {
  Arg,
  ArgPart,
  Diagnostic,
  HubProto,
  IngestSpec,
  PipelineSettings,
  RestartPolicy,
  SecretRef,
  SlateSpec,
  VideoCodec
} from '@coil/schema'

/**
 * - `input`: brings a stream into the hub.
 * - `filter`: changes the picture or the sound. It works on decoded frames, so it has no process
 *   of its own: every filter between a hub stream and an encoder runs inside that encoder's process.
 * - `switch`: chooses between two hub streams. No process and no stream of its own: the engine
 *   points whatever reads from it at one source or the other.
 * - `process`: an encoder. Ends a chain of filters and publishes the result to the hub.
 * - `output`: copies a hub stream somewhere. Never decodes or encodes.
 */
export type BlockCategory = 'input' | 'switch' | 'filter' | 'process' | 'output'

/** The picture format an encoder emits: what graphics placed before it are sized against. */
export interface Frame {
  width: number
  height: number
  fps: number
}

/** One filter block's contribution to its encoder's ffmpeg filter graph. */
export interface FilterStep {
  /** Filters applied to the picture, in order. Each is a complete, already escaped ffmpeg filter. */
  video?: string[]
  /** Filters applied to the sound, in order. */
  audio?: string[]
  /** A second picture laid over the main one. Applied after `video`. */
  overlay?: {
    /** ffmpeg input arguments for the overlaid picture, ending in `-i <file>`. */
    input: Arg[]
    /** Filters applied to the overlaid picture before compositing. */
    prepare: string[]
    /** The `overlay=…` filter that places it. */
    place: string
  }
  /**
   * `frame`: draws in output pixels, so the picture is fitted to the encoder's size first.
   * `source` (default): works on whatever size arrives.
   */
  space?: 'source' | 'frame'
  /** Changes the picture's size or shape, so it has to be fitted to the output size again afterwards. */
  reshapes?: boolean
  /** ffmpeg features this step needs (see `WorkerPlan.needs`). */
  needs?: string[]
}

/** File properties known after a local header check, before any live worker is stopped. */
export interface FileMedia {
  transportStream: boolean
  audio: readonly { language?: string }[]
}

/** What the compiler hands a block when asking it for its part of the plan. */
export interface PlanContext {
  nodeId: string
  settings: PipelineSettings
  /** Hub path this block publishes (`src/<id>` or `stage/<id>`). Empty for filters and outputs. */
  self: string
  /** Hub path this block reads. Empty for inputs and filters. */
  upstream: string
  /** Preserve the common MPEG-TS clock when encoding a contribution feed. */
  contributionClock?: boolean
  /** Video codec of the stream this block reads, when an encoder upstream fixes it. */
  upstreamVideoCodec?: VideoCodec
  /** Whether a reader can advertise enhanced RTMP for a source of unknown codec. */
  enhancedRtmp?: boolean
  /** Keyed by absolute path. A dry plan for a new file can precede its preflight. */
  files?: ReadonlyMap<string, FileMedia>
  /** How many audio tracks the stream this block reads carries. 1 for inputs. */
  upstreamAudioTracks: number
  /** For a filter: the picture format of the encoder it runs in. */
  frame?: Frame
  /** For an encoder: the filter blocks between its hub stream and itself, planned for `frame`. */
  filters(frame: Frame): FilterStep[]
  /** Placeholder for a hub URL; the engine fills in port and credentials at spawn time. */
  hub(path: string, proto: HubProto, mode: 'read' | 'publish'): ArgPart
}

export interface BlockPlan {
  /** Properties of the hub path this block publishes (inputs and encoders). */
  path?: {
    alwaysAvailable: boolean
    slate?: SlateSpec
    ingest?: IngestSpec
    /** How many audio tracks the stream carries. Defaults to one. */
    audioTracks?: number
    /** Let readers start on the fallback before the first publisher arrives. */
    preRoll?: boolean
  }
  /** The ffmpeg process this block needs, if any. Listener inputs need none: the hub is the listener. */
  worker?: {
    label: string
    argv: Arg[]
    /** The same command aimed at a backup destination, for outputs that have one. */
    backupArgv?: Arg[]
    /** The process watches the stream for faults and reports them in its log. */
    watch?: boolean
    alarmTiming?: { blackAfterSec: number; frozenAfterSec: number }
    restart: RestartPolicy
    needs?: string[]
  }
  /** What a filter block adds to its encoder's process. */
  filter?: FilterStep
  /**
   * For an output that receivers call in to: served by the hub straight from the stream this block
   * is connected to, so it needs no process.
   */
  serve?: { protocol: 'srt'; exposure: 'local' | 'lan'; port: number; key: SecretRef }
  /** For a switch block: how it chooses between its two sources. */
  switch?: {
    mode: 'auto' | 'main' | 'backup'
    switchAfterSec: number
    returnAfterSec: number
    /** Watch the main source for these faults and treat it as lost while one lasts. */
    watch?: { blackAfterSec: number; frozenAfterSec: number; silentAfterSec: number; silenceBelowDb: number }
    /** Independently qualify the standby before an automatic take. */
    watchBackup?: {
      blackAfterSec: number
      frozenAfterSec: number
      silentAfterSec: number
      silenceBelowDb: number
    }
  }
  diagnostics?: Omit<Diagnostic, 'nodeId'>[]
}

/** How to ask a source what it holds, before anything runs. */
export interface SourceProbePlan {
  /** ffprobe input arguments, ending in the source's address. Built by the block, like its worker's. */
  input: Arg[]
  /**
   * The source serves one reader at a time (a UDP port, an SRT listener), so it cannot be asked
   * while the pipeline is reading it.
   */
  exclusive?: boolean
}

export interface BlockUi {
  label: string
  description: string
  icon: string
  /** One-click starting points that fill in part of the config (never a secret). */
  presets?: { label: string; config: Record<string, unknown> }[]
  /** The one line shown under the block's name on the canvas. Given raw, possibly incomplete config. */
  summary?: (config: Record<string, unknown>) => string
}

/**
 * Everything about one block type, in one place: its config schema (which
 * drives validation and the generated form), how it looks in the palette, and
 * what it contributes to a RunPlan.
 */
export interface BlockDef<S extends z.ZodType = z.ZodType> {
  type: string
  category: BlockCategory
  /**
   * For an output that only looks at its stream and sends it nowhere. Warnings about an output
   * losing its destination do not apply to it.
   */
  passive?: boolean
  config: S
  ui: BlockUi
  // Method syntax on purpose: lets a BlockDef<Specific> sit in a BlockDef[] registry.
  plan(config: z.output<S>, ctx: PlanContext): BlockPlan
  /** For inputs that fetch a source themselves: how to list that source's tracks. */
  probe?(config: z.output<S>): SourceProbePlan
}

export function defineBlock<S extends z.ZodType>(def: BlockDef<S>): BlockDef<S> {
  return def
}
