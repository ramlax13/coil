import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import { failoverSwitch } from '@coil/blocks'
import { canConnect, fromDoc, slotFor, switchHandleFor, toDoc } from './doc'
import type { FlowNode } from './doc'
import { summarize } from './summary'

const node = (blockType: string, id: string): FlowNode => ({
  id,
  type: 'block',
  position: { x: 0, y: 0 },
  data: { blockType, config: {} }
})
const edge = (source: string, target: string, targetHandle?: string): Edge => ({
  id: `${source}-${target}`,
  source,
  target,
  ...(targetHandle ? { targetHandle } : {})
})

const nodes = [
  node('input.rtmpListen', 'cam'),
  node('input.file', 'spare'),
  node('input.testPattern', 'bars'),
  node('switch.failover', 'sw'),
  node('switch.failover', 'sw2'),
  node('filter.crop', 'crop'),
  node('process.encode', 'enc'),
  node('output.rtmp', 'out')
]

describe('the Backup switch on the canvas', () => {
  it('takes two sources, one on each of its inputs', () => {
    expect(canConnect(nodes, [], 'cam', 'sw', 'main')).toBe(true)
    const withMain = [edge('cam', 'sw', 'main')]
    expect(canConnect(nodes, withMain, 'spare', 'sw', 'backup')).toBe(true)
    // An input that is already used is refused; so is a third source.
    expect(canConnect(nodes, withMain, 'spare', 'sw', 'main')).toBe(false)
    const both = [...withMain, edge('spare', 'sw', 'backup')]
    expect(canConnect(nodes, both, 'bars', 'sw', 'backup')).toBe(false)
    expect(canConnect(nodes, both, 'bars', 'sw')).toBe(false)
  })

  it('puts a connection dropped on the block itself on main first, then on backup', () => {
    expect(switchHandleFor([], 'sw')).toBe('main')
    expect(switchHandleFor([edge('cam', 'sw', 'main')], 'sw')).toBe('backup')
    expect(switchHandleFor([edge('cam', 'sw', 'backup')], 'sw')).toBe('main')
    expect(switchHandleFor([edge('cam', 'sw', 'main'), edge('spare', 'sw', 'backup')], 'sw')).toBeNull()
  })

  it('takes inputs and encoders as sources, and nothing else', () => {
    expect(canConnect(nodes, [], 'enc', 'sw', 'backup')).toBe(true)
    expect(canConnect(nodes, [], 'crop', 'sw', 'main')).toBe(false)
    expect(canConnect(nodes, [], 'sw2', 'sw', 'main')).toBe(false)
    expect(canConnect(nodes, [], 'out', 'sw', 'main')).toBe(false)
  })

  it('feeds picture blocks, encoders and outputs like any source', () => {
    for (const target of ['crop', 'enc', 'out']) expect(canConnect(nodes, [], 'sw', target)).toBe(true)
    expect(canConnect(nodes, [], 'sw', 'cam')).toBe(false)
  })

  it('cannot be its own backup, however long the way round', () => {
    const edges = [edge('cam', 'sw', 'main'), edge('sw', 'crop'), edge('crop', 'enc')]
    expect(canConnect(nodes, edges, 'enc', 'sw', 'backup')).toBe(false)
  })

  it('keeps which input is which when a pipeline is saved and opened again', () => {
    const saved = toDoc({
      meta: { id: 'p', name: 'P', settings: { keepAliveOnSourceLoss: true } },
      nodes,
      edges: [edge('spare', 'sw', 'backup'), edge('cam', 'sw', 'main'), edge('sw', 'enc'), edge('enc', 'out')]
    }) as { edges: Record<string, unknown>[] }
    expect(saved.edges[0]).toEqual({ id: 'spare-sw', source: 'spare', target: 'sw', targetHandle: 'backup' })
    // An ordinary connection carries no handle in the file.
    expect(saved.edges[2]).toEqual({ id: 'sw-enc', source: 'sw', target: 'enc' })

    const opened = fromDoc(saved)
    expect(opened.ok && opened.doc.edges.map((e) => e.targetHandle)).toEqual([
      'backup',
      'main',
      undefined,
      undefined
    ])
  })

  it('reads a hand-written file with no handles the way the engine does: first is main', () => {
    const opened = fromDoc({
      schemaVersion: 1,
      id: 'p',
      nodes: [
        { id: 'cam', type: 'input.testPattern' },
        { id: 'spare', type: 'input.testPattern' },
        { id: 'sw', type: 'switch.failover' }
      ],
      edges: [
        { id: 'a', source: 'cam', target: 'sw' },
        { id: 'b', source: 'spare', target: 'sw' }
      ]
    })
    expect(opened.ok && opened.doc.edges.map((e) => e.targetHandle)).toEqual(['main', 'backup'])
  })

  it('lands beside the inputs when added, and says how it is set', () => {
    expect(slotFor([], 'switch').x).toBe(320)
    expect(summarize('switch.failover', failoverSwitch.config.parse({}))).toBe(
      'Backup after 3 s · back after 10 s'
    )
    expect(summarize('switch.failover', { mode: 'backup' })).toBe('Held on backup')
  })
})
