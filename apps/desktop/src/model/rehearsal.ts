import example from '../../../../examples/failover-rehearsal.json'
import { fromDoc } from './doc'
import type { EditorDoc } from './doc'

/** A fresh editable copy. The same file is available to the CLI and the integration tests. */
export function rehearsalDoc(): EditorDoc {
  const parsed = fromDoc(example)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.doc
}

// The guide can operate the Main encoder, so an imported document's ID alone is insufficient.
// Layout and selection can change. Hide the controls as soon as any routing or media setting changes.
function signature({ nodes, edges, meta }: EditorDoc) {
  return JSON.stringify([
    meta.settings,
    nodes.map(({ id, data }) => [id, data.blockType, data.label, data.config]),
    edges.map(({ source, target, targetHandle }) => [source, target, targetHandle])
  ])
}
const expected = signature(rehearsalDoc())
export const isRehearsal = (doc: EditorDoc) => doc.meta.id === example.id && signature(doc) === expected
