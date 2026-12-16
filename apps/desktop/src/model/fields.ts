import { z } from 'zod'
import type { BlockDef } from '@coil/blocks'

/** One input in a block's config form, derived from the block's zod schema. */
export interface Field {
  key: string
  title: string
  description?: string
  required: boolean
  kind: 'text' | 'number' | 'boolean' | 'select' | 'secret' | 'path' | 'color' | 'tracks' | 'device'
  /** For `select`. */
  options?: (string | number)[]
  /** For `select`: what to show for an option, where the stored value is not self-explanatory. */
  labels?: Record<string, string>
  /** For `number`. */
  min?: number
  max?: number
  integer?: boolean
  /** For `path`: what the path should point at. */
  pathKind?: 'file' | 'directory'
  /** For `device`: a camera or capture card, or an audio input. */
  deviceKind?: 'video' | 'audio'
  default?: unknown
}

interface JsonSchema {
  type?: string
  title?: string
  description?: string
  default?: unknown
  enum?: (string | number)[]
  const?: string | number
  anyOf?: JsonSchema[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  minimum?: number
  maximum?: number
  format?: string
  labels?: Record<string, string>
}

const humanize = (key: string): string =>
  key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase())

function fieldFor(key: string, s: JsonSchema, required: boolean): Field {
  const field: Field = { key, title: s.title ?? humanize(key), required, kind: 'text' }
  if (s.description) field.description = s.description
  if (s.default !== undefined) field.default = s.default

  // A union of literals (frame rates, bitrates) arrives as anyOf-of-const.
  const literals = s.anyOf?.every((o) => o.const !== undefined) ? s.anyOf.map((o) => o.const!) : undefined
  if (s.properties && '$secret' in s.properties) {
    field.kind = 'secret'
  } else if (s.enum ?? literals) {
    field.kind = 'select'
    field.options = s.enum ?? literals!
    if (s.labels) field.labels = s.labels
  } else if (s.type === 'boolean') {
    field.kind = 'boolean'
  } else if (s.type === 'number' || s.type === 'integer') {
    field.kind = 'number'
    field.integer = s.type === 'integer'
    if (s.minimum !== undefined) field.min = s.minimum
    if (s.maximum !== undefined) field.max = s.maximum
  } else if (s.format === 'file' || s.format === 'directory') {
    field.kind = 'path'
    field.pathKind = s.format
  } else if (s.format === 'color') {
    field.kind = 'color'
  } else if (s.format === 'video-device' || s.format === 'audio-device') {
    // Text, with the devices found on this computer offered beside it.
    field.kind = 'device'
    field.deviceKind = s.format === 'video-device' ? 'video' : 'audio'
  } else if (s.format === 'source-audio-tracks') {
    // Text, with the source's own track list offered beside it.
    field.kind = 'tracks'
  }
  return field
}

const cache = new Map<string, Field[]>()

/**
 * The form for a block, generated from its config schema. Adding a block type
 * needs no UI code: titles, descriptions, ranges, choices and defaults all
 * come from the one schema that also validates the config.
 */
export function fieldsOf(block: BlockDef): Field[] {
  let fields = cache.get(block.type)
  if (!fields) {
    const schema = z.toJSONSchema(block.config, { io: 'input' }) as JsonSchema
    const required = new Set(schema.required ?? [])
    fields = Object.entries(schema.properties ?? {}).map(([key, s]) => fieldFor(key, s, required.has(key)))
    cache.set(block.type, fields)
  }
  return fields
}

/** Config for a freshly added block: every default written out, so a saved pipeline does not depend on them. */
export function defaultConfig(block: BlockDef): Record<string, unknown> {
  const config: Record<string, unknown> = {}
  for (const field of fieldsOf(block)) if (field.default !== undefined) config[field.key] = field.default
  return config
}

/** Per-field validation messages for a config, straight from the block's schema. */
export function fieldErrors(block: BlockDef, config: Record<string, unknown>): Record<string, string> {
  const result = block.config.safeParse(config)
  if (result.success) return {}
  const errors: Record<string, string> = {}
  for (const issue of result.error.issues) {
    const key = String(issue.path[0] ?? '')
    if (key && !(key in errors)) errors[key] = issue.message
  }
  return errors
}
