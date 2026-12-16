import { describe, expect, it } from 'vitest'
import { parseDoc } from './doc'

const minimal = { schemaVersion: 1, id: 'p1' }

describe('parseDoc', () => {
  it('accepts a minimal document and fills in defaults', () => {
    const result = parseDoc(minimal)
    expect(result).toEqual({
      ok: true,
      doc: {
        schemaVersion: 1,
        id: 'p1',
        name: 'Untitled pipeline',
        nodes: [],
        edges: [],
        settings: { keepAliveOnSourceLoss: true }
      }
    })
  })

  it('fills node defaults', () => {
    const result = parseDoc({ ...minimal, nodes: [{ id: 'a', type: 'input.file' }] })
    expect(result.ok && result.doc.nodes[0]).toEqual({
      id: 'a',
      type: 'input.file',
      position: { x: 0, y: 0 },
      config: {}
    })
  })

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'pipeline'],
    ['no version', { id: 'p1' }],
    ['a fractional version', { schemaVersion: 1.5, id: 'p1' }]
  ])('rejects %s without throwing', (_name, raw) => {
    const result = parseDoc(raw)
    expect(result.ok).toBe(false)
  })

  it('explains a document from a newer version', () => {
    const result = parseDoc({ schemaVersion: 2, id: 'p1' })
    expect(result).toMatchObject({ ok: false, diagnostics: [{ code: 'doc.tooNew' }] })
  })

  it('rejects node ids that would be unsafe in a hub path or a file name', () => {
    for (const id of ['../etc', 'a b', 'a/b', 'a?user=x', '', 'x'.repeat(41)]) {
      const result = parseDoc({ ...minimal, nodes: [{ id, type: 'input.file' }] })
      expect(result.ok, id).toBe(false)
    }
  })

  it('says where an invalid value is', () => {
    const result = parseDoc({ ...minimal, edges: [{ id: 'e', source: 'a' }] })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.diagnostics[0]?.message).toMatch(/^edges\.0\.target: /)
  })
})
