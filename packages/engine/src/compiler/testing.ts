import { PipelineDocSchema } from '@coil/schema'
import type { PipelineDoc } from '@coil/schema'

export type NodeInput = { id: string; type: string; label?: string; config?: Record<string, unknown> }

/** Build a doc from nodes and "a>b" edge shorthand. */
export function doc(
  nodes: NodeInput[],
  edges: string[],
  settings?: { keepAliveOnSourceLoss: boolean }
): PipelineDoc {
  return PipelineDocSchema.parse({
    schemaVersion: 1,
    id: 'test',
    nodes,
    edges: edges.map((e, i) => {
      const [source, target] = e.split('>')
      return { id: `e${i}`, source, target }
    }),
    ...(settings ? { settings } : {})
  })
}
