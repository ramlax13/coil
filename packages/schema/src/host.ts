import { z } from 'zod'
import { DiagnosticSchema } from './diagnostics'
import { NodeIdSchema } from './doc'
import { PlanDiffSchema, RunPlanSchema } from './plan'
import { CaptureDevicesSchema, ProbeReplySchema } from './probe'
import { EngineEventSchema, EngineSnapshotSchema, LogLineSchema } from './protocol'

/**
 * The host API: everything a UI may ask of the process that owns the engine.
 * Transport-agnostic. The same calls travel over loopback HTTP today and over
 * Electron IPC once the desktop shell exists. Every call's parameters are
 * validated on the host side before anything acts on them.
 *
 * Note what is absent: there is no call that returns a secret's value, and no
 * call that takes ffmpeg arguments or a command to run. (`source.probe` takes
 * a block's settings, exactly as a document does, and the block builds the
 * command.)
 */

/** A pipeline document as the UI sends it. Validated fully by the engine; here it only has to be an object. */
const RawDoc = z.record(z.string(), z.unknown())
// The client can require that the reviewed pipeline still be applied when a command executes.
const expectedPlanId = z.string().min(1).max(64).optional()

export const AppStateSchema = z.object({
  snapshot: EngineSnapshotSchema,
  /** The autosaved pipeline, if there is one. */
  doc: z.unknown().nullable(),
  /** Ids of secrets that have a value. Never the values. */
  secretIds: z.array(z.string()),
  /** Whether secret values survive a restart of the app. */
  secretsPersist: z.boolean()
})
export type AppState = z.infer<typeof AppStateSchema>

export const PlanReplySchema = z.object({
  planId: z.string().optional(),
  plan: RunPlanSchema,
  diagnostics: z.array(DiagnosticSchema),
  diff: PlanDiffSchema.optional(),
  /**
   * Whether the pipeline could start with its outputs held, even if `diagnostics` has errors:
   * a destination that is not filled in yet stops Start, and must not stop a look at the rest.
   */
  canPreview: z.boolean(),
  /** The commands the plan would run, with secrets masked. */
  commands: z.array(z.object({ id: z.string(), label: z.string(), command: z.array(z.string()) }))
})
export type PlanReply = z.infer<typeof PlanReplySchema>

export const ApplyReplySchema = z.object({
  ok: z.boolean(),
  diagnostics: z.array(DiagnosticSchema),
  diff: PlanDiffSchema.optional(),
  /**
   * Outputs that "start all outputs" left off because they cannot start yet (no address, no key).
   * The rest were started; `diagnostics` says what each of these still lacks.
   */
  skipped: z.array(z.string()).optional()
})
export type ApplyReply = z.infer<typeof ApplyReplySchema>

export const IngestAddressSchema = z.object({ server: z.string(), streamKey: z.string() })
export type IngestAddress = z.infer<typeof IngestAddressSchema>

const SecretId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export const FfmpegInstallSchema = z.object({
  phase: z.enum(['downloading', 'unpacking']),
  /** Bytes downloaded so far. */
  received: z.number()
})
export type FfmpegInstall = z.infer<typeof FfmpegInstallSchema>

/** Whether this computer has an FFmpeg Coil can use, and the one Coil offers to install if not. */
export const FfmpegStatusSchema = z.object({
  state: z.enum(['ready', 'missing', 'old', 'broken']),
  /** The version found, when one could be read. */
  version: z.string().optional(),
  /** Oldest major version that is accepted. */
  minimum: z.number(),
  /** What `ffmpeg.install` would fetch. Absent where Coil cannot install it or already has. */
  offer: z.object({ version: z.string(), bytes: z.number() }).optional(),
  /** Present while an install is running. */
  install: FfmpegInstallSchema.optional(),
  /** Why the last install did not finish. */
  error: z.string().optional()
})
export type FfmpegStatus = z.infer<typeof FfmpegStatusSchema>

/** Every host method: its parameters and its result. */
export const HostMethods = {
  'state.get': { params: z.object({}), result: AppStateSchema },
  'doc.save': { params: z.object({ doc: RawDoc }), result: z.null() },
  'engine.plan': { params: z.object({ doc: RawDoc }), result: PlanReplySchema },
  /**
   * Start the pipeline, or apply an edit to a running one. `outputs: 'hold'` matters only when
   * starting: inputs and encoders run, so everything can be looked at, and no output sends anything
   * until it is started with `engine.setRunning`.
   */
  'engine.apply': {
    params: z.object({ doc: RawDoc, outputs: z.enum(['run', 'hold']).optional(), expectedPlanId }),
    result: ApplyReplySchema
  },
  /**
   * Start or stop single encoders and outputs of the running pipeline, leaving every other block's
   * process alone. `allOutputs` ends a hold: every output that is off starts. Acts on the pipeline
   * as it was last applied, never on unapplied edits.
   */
  'engine.setRunning': {
    params: z.object({
      expectedPlanId,
      on: z.array(NodeIdSchema).max(200).default([]),
      off: z.array(NodeIdSchema).max(200).default([]),
      allOutputs: z.boolean().default(false)
    }),
    result: ApplyReplySchema
  },
  /** Tell the running engine what the blocks are called now, for its messages. Restarts nothing. */
  'engine.rename': {
    params: z.object({ names: z.record(NodeIdSchema, z.string().max(60)), expectedPlanId }),
    result: z.null()
  },
  'engine.stop': { params: z.object({ expectedPlanId }), result: z.null() },
  'engine.restartWorker': {
    params: z.object({ id: z.string().max(100), expectedPlanId }),
    result: z.boolean()
  },
  'engine.logTail': {
    params: z.object({ workerId: z.string().max(100), count: z.number().int().min(1).max(500).default(100) }),
    result: z.array(LogLineSchema)
  },
  'secrets.set': { params: z.object({ id: SecretId, value: z.string().min(1).max(4096) }), result: z.null() },
  'secrets.delete': { params: z.object({ id: SecretId }), result: z.null() },
  /**
   * What to type into OBS for an ingest block. This is the one place a key is
   * shown back to the user, and only for a block they ask about.
   */
  'ingest.address': {
    params: z.object({ nodeId: z.string().max(40) }),
    result: IngestAddressSchema.nullable()
  },
  /**
   * What to type into a decoder or player so it can call in to a listener output. Like
   * `ingest.address` it shows the user their own key, for the one block they ask about.
   */
  'listener.address': {
    params: z.object({ nodeId: z.string().max(40) }),
    result: z.object({ url: z.string() }).nullable()
  },
  'ffmpeg.status': { params: z.object({}), result: FfmpegStatusSchema },
  /**
   * Download and install the one FFmpeg build Coil pins. Takes no address, version or path: a UI can
   * only say yes. Returns at once; progress and the outcome arrive as `ffmpeg` events.
   */
  'ffmpeg.install': { params: z.object({}), result: FfmpegStatusSchema },
  /** The cameras, capture cards and audio inputs on this computer, for a capture input to choose from. */
  'devices.list': { params: z.object({}), result: CaptureDevicesSchema },
  /**
   * Ask an input's source what tracks it holds, so they can be chosen from a list. Works on the
   * settings as they are in the editor, saved or not. `nodeId` lets the host refuse to disturb a
   * source the running pipeline is reading.
   */
  'source.probe': {
    params: z.object({
      nodeId: NodeIdSchema.optional(),
      type: z.string().max(60),
      config: z.record(z.string(), z.unknown())
    }),
    result: ProbeReplySchema
  }
} as const

export type HostMethod = keyof typeof HostMethods
export type HostParams<M extends HostMethod> = z.input<(typeof HostMethods)[M]['params']>
export type HostResult<M extends HostMethod> = z.output<(typeof HostMethods)[M]['result']>

export const HostRequestSchema = z.object({ method: z.string(), params: z.unknown().optional() })

export const HostEventSchema = z.discriminatedUnion('type', [
  ...EngineEventSchema.options,
  /** The set of secrets that have values changed. */
  z.object({ type: z.literal('secrets'), secretIds: z.array(z.string()) }),
  /** An FFmpeg install moved on, finished or failed. */
  z.object({ type: z.literal('ffmpeg'), status: FfmpegStatusSchema })
])
export type HostEvent = z.infer<typeof HostEventSchema>
