import { z } from 'zod'
import { DiagnosticSchema } from './diagnostics'
import { SecretRefSchema } from './doc'

/**
 * RunPlan: what should be running for a given PipelineDoc. Computed by the
 * compiler, never persisted. It is deterministic and contains no runtime
 * values: hub URLs (ports, credentials) and secrets appear as placeholders
 * that the engine fills in when it spawns a worker.
 */

export const HubProtoSchema = z.enum(['rtsp', 'rtmp', 'srt'])
export type HubProto = z.infer<typeof HubProtoSchema>

export const ArgPartSchema = z.union([
  z.string(),
  /** A URL on the local hub for reading or publishing `path`. */
  z.strictObject({
    hub: z.object({ path: z.string(), proto: HubProtoSchema, mode: z.enum(['read', 'publish']) })
  }),
  /**
   * A secret value, substituted at spawn time and never logged. `encode: 'uri'` percent-encodes it,
   * for a password that sits in the user-info part of a URL.
   */
  z.strictObject({ secret: z.string(), encode: z.literal('uri').optional() })
])
export type ArgPart = z.infer<typeof ArgPartSchema>

/** One argv element: a literal, or parts concatenated into a single argument. */
export const ArgSchema = z.union([z.string(), z.array(ArgPartSchema)])
export type Arg = z.infer<typeof ArgSchema>

export const VideoCodecSchema = z.enum(['h264', 'hevc'])
export type VideoCodec = z.infer<typeof VideoCodecSchema>

/** Stream format a stage always emits; its fallback slate is rendered to match. */
export const SlateSpecSchema = z.object({
  width: z.number().int(),
  height: z.number().int(),
  /** Nominal rate. 23.976, 29.97 and 59.94 stand for the exact NTSC rates (24000/1001 and so on). */
  fps: z.number(),
  sampleRate: z.number().int(),
  videoCodec: VideoCodecSchema,
  /** How many audio tracks the stage emits. Absent means one. */
  audioTracks: z.number().int().min(2).optional(),
  /** The line on the plain card, when it is not the standard one. */
  text: z.string().optional(),
  /** A picture to show instead of the card: an absolute path, with forward slashes. */
  image: z.string().optional()
})
export type SlateSpec = z.infer<typeof SlateSpecSchema>

export const IngestSpecSchema = z.object({
  protocol: z.enum(['rtmp', 'srt']),
  /** `local`: only this machine can publish. `lan`: listens on all interfaces. */
  exposure: z.enum(['local', 'lan']),
  port: z.number().int(),
  key: SecretRefSchema
})
export type IngestSpec = z.infer<typeof IngestSpecSchema>

/** A receiver that calls in to the hub and is sent a path's stream: a pull-style output. */
export const ServeSpecSchema = z.object({
  /** The output block this is. It is also the user name the receiver presents. */
  nodeId: z.string(),
  protocol: z.literal('srt'),
  exposure: z.enum(['local', 'lan']),
  port: z.number().int(),
  key: SecretRefSchema
})
export type ServeSpec = z.infer<typeof ServeSpecSchema>

export const HubPathPlanSchema = z.object({
  /** `src/<nodeId>` for inputs, `stage/<nodeId>` for processing stages. */
  name: z.string(),
  nodeId: z.string(),
  kind: z.enum(['src', 'stage']),
  /** Readers stay connected (seeing a fallback) while no publisher is attached. */
  alwaysAvailable: z.boolean(),
  slate: SlateSpecSchema.optional(),
  /** How many audio tracks the stream carries. Absent means one. */
  audioTracks: z.number().int().min(2).optional(),
  /**
   * Readers may start on this path's fallback before anything has published to it, so a slate goes
   * out ahead of the show. Without it a reader waits for the first real publisher.
   */
  preRoll: z.boolean().optional(),
  /** Present when an external encoder (OBS, a hardware encoder) publishes this path. */
  ingest: IngestSpecSchema.optional(),
  /** Receivers allowed to call in and read this path, one per listener output connected to it. */
  serve: z.array(ServeSpecSchema).optional()
})
export type HubPathPlan = z.infer<typeof HubPathPlanSchema>

export const WorkerKindSchema = z.enum(['source', 'encode', 'egress'])
export type WorkerKind = z.infer<typeof WorkerKindSchema>

export const RestartPolicySchema = z.union([
  z.literal('always'),
  z.literal('never'),
  z.object({ max: z.number().int().positive() })
])
export type RestartPolicy = z.infer<typeof RestartPolicySchema>

export const WorkerPlanSchema = z.object({
  /** Stable across compiles: `<kind>:<nodeId>`. */
  id: z.string(),
  /** Hash of everything that defines the process. Unchanged hash means the worker is left alone. */
  specHash: z.string(),
  kind: WorkerKindSchema,
  /** Canvas blocks this worker represents, for mapping health back to the UI. */
  nodeIds: z.array(z.string()),
  label: z.string(),
  /** Hub path this worker consumes; it is not started until that path has a real publisher. */
  reads: z.string().optional(),
  /**
   * A second hub path this worker can read in place of `reads`, and the Backup switch block that
   * decides which. The command is compiled for `reads`; the engine points it at the other when the
   * switch says so.
   */
  backupReads: z.string().optional(),
  switch: z.string().optional(),
  /** Hub path this worker publishes. */
  writes: z.string().optional(),
  argv: z.array(ArgSchema),
  /**
   * The same job done against a backup destination. The engine runs this in place of `argv` when
   * the main one keeps failing, and goes back to `argv` when this one does.
   */
  backupArgv: z.array(ArgSchema).optional(),
  restart: RestartPolicySchema,
  /**
   * What this command needs from the ffmpeg build, checked before anything starts:
   * `encoder:libx264`, `filter:drawtext`, `protocol:srt`, or `hardware:h264_nvenc` (an encoder
   * that also needs a working GPU and driver). Not part of the worker's identity.
   */
  needs: z.array(z.string()).optional(),
  /** This worker watches its stream for faults; the engine reads alarms from what it logs. */
  watch: z.boolean().optional(),
  /** FFmpeg emits the start of every black frame sequence, including brief transitions. */
  alarmTiming: z.object({ blackAfterSec: z.number(), frozenAfterSec: z.number() }).optional()
})
export type WorkerPlan = z.infer<typeof WorkerPlanSchema>

/** A Backup switch block: two hub streams, and the rule for choosing between them. */
export const SwitchPlanSchema = z.object({
  nodeId: z.string(),
  main: z.string(),
  backup: z.string(),
  /** `auto` follows the main source's health; the others hold one source whatever happens. */
  mode: z.enum(['auto', 'main', 'backup']),
  /** How long main must be gone before the backup is used. */
  switchAfterSec: z.number(),
  /** How long main must be back before it is used again. */
  returnAfterSec: z.number(),
  /** The worker that watches the main source for faults, when the switch acts on those too. */
  watcher: z.string().optional(),
  /** A monitored backup must have a healthy observation window before an automatic take. */
  standby: z.object({ watcher: z.string(), checkSec: z.number() }).optional()
})
export type SwitchPlan = z.infer<typeof SwitchPlanSchema>

export const RunPlanSchema = z.object({
  hubPaths: z.array(HubPathPlanSchema),
  workers: z.array(WorkerPlanSchema),
  /** Absent when the pipeline has no Backup switch. Not part of any worker's identity. */
  switches: z.array(SwitchPlanSchema).optional(),
  diagnostics: z.array(DiagnosticSchema)
})
export type RunPlan = z.infer<typeof RunPlanSchema>

export const WorkerRefSchema = z.object({
  id: z.string(),
  kind: WorkerKindSchema,
  label: z.string(),
  nodeIds: z.array(z.string())
})
export type WorkerRef = z.infer<typeof WorkerRefSchema>

/** What applying a plan would do to what is running now. Powers "this will restart: …". */
export const PlanDiffSchema = z.object({
  start: z.array(WorkerRefSchema),
  stop: z.array(WorkerRefSchema),
  restart: z.array(WorkerRefSchema),
  unchanged: z.array(WorkerRefSchema),
  hub: z.object({
    addPaths: z.array(z.string()),
    removePaths: z.array(z.string()),
    changePaths: z.array(z.string()),
    /** External ingest listeners change, which briefly reconnects every stream. */
    listenersChange: z.boolean()
  }),
  /** Blocks whose stream is interrupted by this change. */
  interruptedNodeIds: z.array(z.string()),
  /**
   * Backup switches that are added, removed or given a new rule. Changing a switch restarts no
   * process by itself; the engine then acts on the new rule, which may move it to its other source.
   */
  switches: z.array(z.string()).optional(),
  /** A different document can reuse all the same worker IDs and settings. */
  documentChanged: z.boolean().optional(),
  /** Blocks with a changed setting that restarts and reconfigures nothing, but still has to be applied. */
  settings: z.array(z.string()).optional()
})
export type PlanDiff = z.infer<typeof PlanDiffSchema>
