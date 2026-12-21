import { z } from 'zod'
import { DiagnosticSchema } from './diagnostics'
import { NodeIdSchema } from './doc'
import { WorkerKindSchema } from './plan'

/**
 * Engine → client state. Transport-agnostic: the same shapes go over a
 * MessagePort to the desktop app or are printed by the CLI.
 */

export const WorkerStateSchema = z.enum([
  'waiting', // upstream not ready yet
  'starting', // process spawned, no evidence of media flowing yet
  'running',
  'degraded', // running, but not keeping up
  'backoff', // exited or was killed; waiting to retry
  'failed', // gave up (restart budget exhausted, or policy is `never`)
  'completed', // exited cleanly and is not meant to restart
  'stopping',
  'stopped'
])
export type WorkerState = z.infer<typeof WorkerStateSchema>

export const WorkerStatsSchema = z.object({
  fps: z.number().optional(),
  videoFrames: z.number().optional(),
  bitrateKbps: z.number().optional(),
  speed: z.number().optional(),
  outTimeMs: z.number(),
  dropFrames: z.number().optional(),
  dupFrames: z.number().optional(),
  /** Media time minus wall time since output first advanced. Grows when latency is accumulating. */
  driftMs: z.number().optional(),
  /** Elapsed monotonic time since output timestamps last moved. */
  progressAgeMs: z.number().optional()
})
export type WorkerStats = z.infer<typeof WorkerStatsSchema>

export const ExitInfoSchema = z.object({
  at: z.number(),
  code: z.number().nullable(),
  signal: z.string().nullable(),
  /** Why it ended, from the supervisor's point of view. */
  reason: z.enum(['exited', 'stalled', 'start-timeout', 'spawn-error', 'stopped']),
  /** Last meaningful stderr line, redacted. */
  message: z.string().optional()
})
export type ExitInfo = z.infer<typeof ExitInfoSchema>

export const WorkerSnapshotSchema = z.object({
  id: z.string(),
  kind: z.union([WorkerKindSchema, z.literal('hub')]),
  label: z.string(),
  nodeIds: z.array(z.string()),
  state: WorkerStateSchema,
  /** When it entered `state` (epoch ms). */
  since: z.number(),
  restarts: z.number(),
  pid: z.number().optional(),
  runningSince: z.number().optional(),
  nextRetryAt: z.number().optional(),
  waitingFor: z.string().optional(),
  lastExit: ExitInfoSchema.optional(),
  stats: WorkerStatsSchema.optional()
})
export type WorkerSnapshot = z.infer<typeof WorkerSnapshotSchema>

export const NodeHealthSchema = z.object({
  nodeId: z.string(),
  state: z.union([WorkerStateSchema, z.literal('idle')]),
  detail: z.string().optional(),
  workerId: z.string().optional(),
  restarts: z.number().optional(),
  runningSince: z.number().optional(),
  stats: WorkerStatsSchema.optional(),
  /**
   * Set when the block is switched off while the pipeline runs: `self` if it was stopped (or is an
   * output held until started), `upstream` if everything that feeds it is off.
   */
  off: z.enum(['self', 'upstream']).optional(),
  /** For a Stream alarm block: the faults it currently sees. Absent when there are none. */
  alarms: z.array(z.enum(['black', 'frozen', 'silent'])).optional(),
  /** Selected input and readiness of both paths, even when a source is held manually. */
  selection: z
    .object({
      label: z.string().optional(),
      active: z.enum(['main', 'backup']),
      mode: z.enum(['auto', 'main', 'backup']),
      mainReady: z.boolean(),
      backupReady: z.boolean()
    })
    .optional()
})
export type NodeHealth = z.infer<typeof NodeHealthSchema>

/** Where an external encoder should publish for a listener input. The key is not included. */
export const IngestInfoSchema = z.object({
  nodeId: z.string(),
  protocol: z.enum(['rtmp', 'srt']),
  exposure: z.enum(['local', 'lan']),
  port: z.number(),
  path: z.string(),
  /** Publish username the key belongs to. */
  user: z.string()
})
export type IngestInfo = z.infer<typeof IngestInfoSchema>

export const EngineStatusSchema = z.enum(['idle', 'applying', 'running', 'stopping'])
export type EngineStatus = z.infer<typeof EngineStatusSchema>

/** Health at Coil's side of the connection. Only a receiver can confirm actual delivery. */
export const OutputHealthSchema = z.object({
  nodeId: NodeIdSchema,
  label: z.string(),
  kind: z.enum(['send', 'listener', 'record']),
  state: z.enum([
    'held',
    'disabled',
    'waiting',
    'starting',
    'retrying',
    'stalled',
    'fallback',
    'backup',
    'sourceFault',
    'impaired',
    'running',
    'unknown'
  ]),
  backupSource: z.boolean(),
  backupServer: z.boolean()
})
export type OutputHealth = z.infer<typeof OutputHealthSchema>

export const IncidentSchema = z.object({
  at: z.number(),
  severity: z.enum(['info', 'warning', 'error']),
  kind: z.enum([
    'pipeline',
    'storage',
    'worker',
    'hub',
    'signal',
    'alarm',
    'switch',
    'destination',
    'overload'
  ]),
  message: z.string(),
  workerId: z.string().optional(),
  nodeIds: z.array(z.string()).optional()
})
export type Incident = z.infer<typeof IncidentSchema>

export const EngineSnapshotSchema = z.object({
  /** Increases on every change; lets a client discard stale updates. */
  revision: z.number(),
  /** Changes on Apply, an operator hold/release or Stop. Telemetry and failover leave it alone. */
  planId: z.string().optional(),
  status: EngineStatusSchema,
  docId: z.string().optional(),
  /** True while outputs are held: none starts until it is started by itself, or all are released. */
  outputsHeld: z.boolean().optional(),
  /** Derived from the last successfully applied pipeline, independent of the editor canvas. */
  outputs: z.array(OutputHealthSchema).optional(),
  /** Recent operator actions and incidents, oldest first, including across renderer reloads. */
  incidents: z.array(IncidentSchema).max(64).optional(),
  hub: WorkerSnapshotSchema.optional(),
  workers: z.array(WorkerSnapshotSchema),
  nodes: z.record(z.string(), NodeHealthSchema),
  ingests: z.array(IngestInfoSchema),
  diagnostics: z.array(DiagnosticSchema)
})
export type EngineSnapshot = z.infer<typeof EngineSnapshotSchema>

export const LogLineSchema = z.object({
  at: z.number(),
  workerId: z.string(),
  stream: z.enum(['stderr', 'stdout', 'engine']),
  line: z.string()
})
export type LogLine = z.infer<typeof LogLineSchema>

export const EngineEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), snapshot: EngineSnapshotSchema }),
  z.object({ type: z.literal('log'), log: LogLineSchema }),
  z.object({
    type: z.literal('alert'),
    at: z.number(),
    severity: z.enum(['info', 'warning', 'error']),
    message: z.string(),
    workerId: z.string().optional(),
    nodeIds: z.array(z.string()).optional()
  })
])
export type EngineEvent = z.infer<typeof EngineEventSchema>
