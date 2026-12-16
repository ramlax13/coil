import { z } from 'zod'

export const DiagnosticSchema = z.object({
  severity: z.enum(['error', 'warning']),
  /** Stable machine-readable code, e.g. `graph.cycle`. */
  code: z.string(),
  message: z.string(),
  /** The canvas block this is about, when there is one. */
  nodeId: z.string().optional(),
  /** The config field this is about, when there is one. */
  field: z.string().optional()
})
export type Diagnostic = z.infer<typeof DiagnosticSchema>

export const hasErrors = (diagnostics: readonly Diagnostic[]): boolean =>
  diagnostics.some((d) => d.severity === 'error')
