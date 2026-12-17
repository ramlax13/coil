import type { Edge, Node } from '@xyflow/react'
import { getBlock } from '@coil/blocks'
import type { BlockCategory } from '@coil/blocks'
import { parseDoc } from '@coil/schema'
import type { PipelineSettings } from '@coil/schema'
import { defaultConfig } from './fields'

/** What the canvas keeps on each node. The node's id and position live on the React Flow node itself. */
export interface BlockData extends Record<string, unknown> {
  blockType: string
  config: Record<string, unknown>
  /** The user's own name for the block, if they gave it one. */
  label?: string
}
export type FlowNode = Node<BlockData, 'block'>

export interface DocMeta {
  id: string
  name: string
  settings: PipelineSettings
}

export interface EditorDoc {
  meta: DocMeta
  nodes: FlowNode[]
  edges: Edge[]
}

const randomId = (): string => Math.random().toString(36).slice(2, 10)

export const emptyDoc = (): EditorDoc => ({
  meta: {
    id: `pipeline-${randomId()}`,
    name: 'Untitled pipeline',
    settings: { keepAliveOnSourceLoss: true }
  },
  nodes: [],
  edges: []
})

/** The pipeline document for what is on the canvas: the form the engine, a save file and an export all share. */
export function toDoc(doc: EditorDoc): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: doc.meta.id,
    name: doc.meta.name,
    nodes: doc.nodes.map((n) => ({
      id: n.id,
      type: n.data.blockType,
      ...(cleanLabel(n.data.label) ? { label: cleanLabel(n.data.label) } : {}),
      position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
      config: n.data.config
    })),
    // A handle is only meaningful on a block with two inputs; elsewhere it is left out of the file.
    edges: doc.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      ...(e.targetHandle ? { targetHandle: e.targetHandle } : {})
    })),
    settings: doc.meta.settings
  }
}

/** Load a pipeline document (autosave or imported file). Returns an error message if it is not one. */
export function fromDoc(raw: unknown): { ok: true; doc: EditorDoc } | { ok: false; error: string } {
  const parsed = parseDoc(raw)
  if (!parsed.ok) return { ok: false, error: parsed.diagnostics[0]?.message ?? 'Not a Coil pipeline' }
  const { doc } = parsed
  return {
    ok: true,
    doc: {
      meta: { id: doc.id, name: doc.name, settings: doc.settings },
      nodes: doc.nodes.map((n) => ({
        id: n.id,
        type: 'block' as const,
        position: n.position,
        data: { blockType: n.type, config: n.config, ...(n.label ? { label: n.label } : {}) }
      })),
      edges: doc.edges.map((e) => {
        const edge: Edge = { id: e.id, source: e.source, target: e.target }
        // Into a switch, the handle says main or backup. A file written by hand may leave it out:
        // then the first connection is main and the second backup, as the compiler reads it.
        if (getBlock(doc.nodes.find((n) => n.id === e.target)?.type ?? '')?.category === 'switch') {
          const earlier = doc.edges.slice(0, doc.edges.indexOf(e)).some((o) => o.target === e.target)
          edge.targetHandle =
            e.targetHandle === 'backup' || (e.targetHandle !== 'main' && earlier) ? 'backup' : 'main'
        }
        return edge
      })
    }
  }
}

export const MAX_LABEL = 60

/** A name as it is saved: trimmed, cut to length, and absent when nothing is left. */
export function cleanLabel(label: string | undefined): string | undefined {
  const text = (label ?? '').trim().slice(0, MAX_LABEL).trim()
  return text === '' ? undefined : text
}

/** What to call a block on screen: the user's name for it, or else the name of its kind. */
export function nameOf(node: Pick<FlowNode, 'data'> | undefined, fallback = ''): string {
  if (!node) return fallback
  return cleanLabel(node.data.label) ?? getBlock(node.data.blockType)?.ui.label ?? fallback
}

/** A block where there is room for one word only: the user's name for it, or else its id. */
export function callOf(nodes: FlowNode[], nodeId: string): string {
  return cleanLabel(nodes.find((n) => n.id === nodeId)?.data.label) ?? nodeId
}

/** The names the user has given, by block id: what the engine uses in its messages. */
export function labelsOf(nodes: FlowNode[]): Record<string, string> {
  const names = Object.create(null) as Record<string, string>
  for (const n of nodes) {
    const label = cleanLabel(n.data.label)
    if (label) names[n.id] = label
  }
  return names
}

/** Can this block be started and stopped by itself while the pipeline runs? Encoders and outputs can. */
export function canSwitch(blockType: string): boolean {
  const category = getBlock(blockType)?.category
  return category === 'process' || category === 'output'
}

/**
 * A short readable id for a new block: `file1`, `encode2`, `rtmp1`. Ids show up
 * in places the user reads (the address to type into OBS, log file names), so
 * they are worth keeping human.
 */
export function nextNodeId(blockType: string, taken: Iterable<string>): string {
  const used = new Set(taken)
  const prefix = (blockType.split('.')[1] ?? 'block').toLowerCase().replace(/[^a-z0-9]/g, '')
  for (let n = 1; ; n++) {
    const id = `${prefix}${n}`
    if (!used.has(id)) return id
  }
}

export function newNode(
  blockType: string,
  position: { x: number; y: number },
  taken: Iterable<string>
): FlowNode | null {
  const block = getBlock(blockType)
  if (!block) return null
  return {
    id: nextNodeId(blockType, taken),
    type: 'block',
    position,
    data: { blockType, config: defaultConfig(block) }
  }
}

/**
 * May `source` be connected to `target`? Mirrors the compiler's rules so the
 * canvas refuses a bad connection as it is being drawn, instead of the user
 * finding out from a diagnostic afterwards.
 */
export function canConnect(
  nodes: FlowNode[],
  edges: Edge[],
  source: string | null,
  target: string | null,
  targetHandle?: string | null
): boolean {
  if (!source || !target || source === target) return false
  const from = getBlock(nodes.find((n) => n.id === source)?.data.blockType ?? '')
  const to = getBlock(nodes.find((n) => n.id === target)?.data.blockType ?? '')
  if (!from || !to) return false
  if (from.category === 'output' || to.category === 'input') return false
  // A filter changes decoded pictures and sound; only an encoder can turn those back into a stream.
  if (from.category === 'filter' && to.category === 'output') return false
  if (to.category === 'switch') {
    // A switch chooses between whole streams: an input or an encoder on each of its two inputs.
    if (from.category !== 'input' && from.category !== 'process') return false
    if (!switchHandleFor(edges, target, targetHandle)) return false
  } else if (edges.some((e) => e.target === target)) {
    // Every other block takes one input.
    return false
  }
  // No loops: the target must not already lead back to the source.
  const downstream = new Set<string>([target])
  for (let grew = true; grew;) {
    grew = false
    for (const e of edges) {
      if (downstream.has(e.source) && !downstream.has(e.target)) {
        downstream.add(e.target)
        grew = true
      }
    }
  }
  return !downstream.has(source)
}

/**
 * Which input of a switch a new connection would use: the one it was dropped on if that is free,
 * or, when it was not dropped on a particular one, main first and then backup. Null if there is no room.
 */
export function switchHandleFor(
  edges: Edge[],
  target: string,
  targetHandle?: string | null
): 'main' | 'backup' | null {
  const taken = new Set(edges.filter((e) => e.target === target).map((e) => e.targetHandle ?? 'main'))
  if (targetHandle === 'main' || targetHandle === 'backup')
    return taken.has(targetHandle) ? null : targetHandle
  return !taken.has('main') ? 'main' : !taken.has('backup') ? 'backup' : null
}

// A switch sits where a picture or sound block would: straight after the inputs.
const COLUMN_X: Record<BlockCategory, number> = {
  input: 0,
  switch: 320,
  filter: 320,
  process: 640,
  output: 960
}
const ROW_HEIGHT = 150

/**
 * Where a block added from the palette should go: inputs on the left, outputs
 * on the right, each new block below the last one in its column. The result
 * reads left to right the way the stream flows, with no overlaps.
 */
export function slotFor(nodes: FlowNode[], category: BlockCategory): { x: number; y: number } {
  const x = COLUMN_X[category]
  const column = nodes.filter((n) => Math.abs(n.position.x - x) < 160)
  const y = column.length === 0 ? 0 : Math.max(...column.map((n) => n.position.y)) + ROW_HEIGHT
  return { x, y }
}

/** Id of the secret a block's field stores its value under. Stable, so re-entering a key replaces the old one. */
export const secretIdFor = (nodeId: string, field: string): string => `${nodeId}_${field}`

/** A random stream key for an ingest block. */
export function generateKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}
