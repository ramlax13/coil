import { z } from 'zod'
import type { Diagnostic } from './diagnostics'

/**
 * A reference to a secret (stream key, passphrase, ingest key). Documents only
 * ever hold references; values are supplied separately when a doc is applied,
 * so a saved or exported pipeline never contains a key.
 */
export const SecretRefSchema = z.strictObject({ $secret: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) })
export type SecretRef = z.infer<typeof SecretRefSchema>

/** Node ids become part of hub path names and worker ids, so keep them URL- and file-safe. */
export const NodeIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,40}$/, 'letters, digits, _ and - only (max 40)')

export const PipelineNodeSchema = z.object({
  id: NodeIdSchema,
  type: z.string().min(1),
  /**
   * The user's own name for this block ("Twitch", "Studio camera"). Shown in place of the block
   * type's name wherever the block is mentioned. It is no part of what runs: renaming restarts nothing.
   */
  label: z.string().trim().min(1).max(60).optional(),
  position: z.object({ x: z.number(), y: z.number() }).default({ x: 0, y: 0 }),
  /** Validated against the block's own schema by the compiler. */
  config: z.record(z.string(), z.unknown()).default({})
})
export type PipelineNode = z.infer<typeof PipelineNodeSchema>

export const PipelineEdgeSchema = z.object({
  id: z.string().min(1),
  source: NodeIdSchema,
  sourceHandle: z.string().nullish(),
  target: NodeIdSchema,
  targetHandle: z.string().nullish()
})
export type PipelineEdge = z.infer<typeof PipelineEdgeSchema>

export const PipelineSettingsSchema = z.object({
  /** Keep outputs connected (showing a slate) while a live source is disconnected. */
  keepAliveOnSourceLoss: z.boolean().default(true)
})
export type PipelineSettings = z.infer<typeof PipelineSettingsSchema>

export const CURRENT_SCHEMA_VERSION = 1

export const PipelineDocSchema = z.object({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
  id: z.string().min(1),
  name: z.string().default('Untitled pipeline'),
  nodes: z.array(PipelineNodeSchema).default([]),
  edges: z.array(PipelineEdgeSchema).default([]),
  settings: PipelineSettingsSchema.default({ keepAliveOnSourceLoss: true })
})
export type PipelineDoc = z.infer<typeof PipelineDocSchema>

/**
 * Migrations, keyed by the version they upgrade *from*. Each returns a doc at
 * version + 1. Empty today; the table exists so version 2 has somewhere to go.
 */
const migrations: Record<number, (doc: Record<string, unknown>) => Record<string, unknown>> = {}

export type ParseDocResult = { ok: true; doc: PipelineDoc } | { ok: false; diagnostics: Diagnostic[] }

/** Migrate and validate an untrusted value (a file from disk, a message from the UI) into a PipelineDoc. */
export function parseDoc(raw: unknown): ParseDocResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, diagnostics: [docError('doc.notObject', 'Pipeline document must be an object')] }
  }
  let current = raw as Record<string, unknown>
  const version = current.schemaVersion
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return {
      ok: false,
      diagnostics: [docError('doc.version', 'Pipeline document has no valid schemaVersion')]
    }
  }
  if (version > CURRENT_SCHEMA_VERSION) {
    return {
      ok: false,
      diagnostics: [
        docError(
          'doc.tooNew',
          `Pipeline was saved by a newer version of Coil (schema ${version}, this build reads up to ${CURRENT_SCHEMA_VERSION})`
        )
      ]
    }
  }
  for (let v = version; v < CURRENT_SCHEMA_VERSION; v++) {
    const migrate = migrations[v]
    if (!migrate) {
      return { ok: false, diagnostics: [docError('doc.noMigration', `No migration from schema ${v}`)] }
    }
    current = migrate(current)
  }
  const parsed = PipelineDocSchema.safeParse(current)
  if (!parsed.success) {
    return {
      ok: false,
      diagnostics: parsed.error.issues.map((issue) =>
        docError('doc.invalid', `${issue.path.join('.') || 'document'}: ${issue.message}`)
      )
    }
  }
  return { ok: true, doc: parsed.data }
}

function docError(code: string, message: string): Diagnostic {
  return { severity: 'error', code, message }
}
