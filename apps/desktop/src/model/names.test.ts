import { describe, expect, it } from 'vitest'
import type { EngineSnapshot, NodeHealth } from '@coil/schema'
import { callOf, canSwitch, cleanLabel, fromDoc, labelsOf, MAX_LABEL, nameOf, toDoc } from './doc'
import type { EditorDoc, FlowNode } from './doc'
import { heldOutputs, lookOf } from './health'

const block = (id: string, blockType: string, label?: string): FlowNode => ({
  id,
  type: 'block',
  position: { x: 0, y: 0 },
  data: { blockType, config: {}, ...(label !== undefined ? { label } : {}) }
})
const editorDoc = (nodes: FlowNode[]): EditorDoc => ({
  meta: { id: 'p', name: 'Test', settings: { keepAliveOnSourceLoss: true } },
  nodes,
  edges: []
})

describe('a block with a name of its own', () => {
  it('is called by it, and by the name of its kind when it has none', () => {
    expect(nameOf(block('rtmp1', 'output.rtmp', 'Twitch'))).toBe('Twitch')
    expect(nameOf(block('rtmp1', 'output.rtmp'))).toBe('RTMP destination')
    // Typing spaces, or clearing the field, is not a name.
    expect(nameOf(block('rtmp1', 'output.rtmp', '   '))).toBe('RTMP destination')
    expect(nameOf(undefined, 'gone')).toBe('gone')
  })

  it('is referred to by its name where there is room for a word, and by its id when it has no name', () => {
    const nodes = [block('rtmp1', 'output.rtmp', 'Twitch'), block('rtmp2', 'output.rtmp')]
    expect(callOf(nodes, 'rtmp1')).toBe('Twitch')
    // Two unnamed blocks of one kind would read the same by kind; their ids tell them apart.
    expect(callOf(nodes, 'rtmp2')).toBe('rtmp2')
    expect(callOf(nodes, 'nobody')).toBe('nobody')
  })

  it('is saved in the pipeline file and read back, and left out of the file when there is none', () => {
    const saved = toDoc(
      editorDoc([block('rtmp1', 'output.rtmp', '  Twitch main  '), block('enc', 'process.encode', '')])
    ) as { nodes: Record<string, unknown>[] }
    expect(saved.nodes[0]).toMatchObject({ id: 'rtmp1', label: 'Twitch main' })
    expect('label' in saved.nodes[1]!).toBe(false)

    const back = fromDoc(saved)
    expect(back.ok && back.doc.nodes.map((n) => n.data.label)).toEqual(['Twitch main', undefined])
  })

  it('is cut to the length a file may hold, so a long one cannot make the pipeline unreadable', () => {
    const long = 'x'.repeat(200)
    expect(cleanLabel(long)).toHaveLength(MAX_LABEL)
    const saved = toDoc(editorDoc([block('a', 'input.testPattern', long)]))
    expect(fromDoc(saved).ok).toBe(true)
  })

  it('is what the engine is told to use in its messages', () => {
    expect(
      labelsOf([
        block('a', 'input.testPattern', 'Bars'),
        block('b', 'process.encode'),
        block('c', 'output.rtmp', ' ')
      ])
    ).toEqual({ a: 'Bars' })
  })
})

describe('starting and stopping one block', () => {
  it('is offered on encoders and outputs only', () => {
    expect(
      ['input.file', 'filter.crop', 'switch.failover', 'process.encode', 'output.rtmp', 'output.alarm'].map(
        canSwitch
      )
    ).toEqual([false, false, false, true, true, true])
  })

  it('draws a block that was switched off as Off, whatever its process state says', () => {
    expect(lookOf('stopped', 'self').label).toBe('Off')
    expect(lookOf('stopped', 'upstream').label).toBe('Off')
    expect(lookOf('stopped').label).toBe('Stopped')
    expect(lookOf('running').label).toBe('Live')
  })

  it('counts the outputs waiting to be started: not encoders, and not outputs behind a stopped encoder', () => {
    const health = (nodeId: string, off?: NodeHealth['off']): NodeHealth => ({
      nodeId,
      state: off ? 'stopped' : 'running',
      ...(off ? { off } : {})
    })
    const snapshot = (status: EngineSnapshot['status']): EngineSnapshot => ({
      revision: 1,
      status,
      workers: [],
      ingests: [],
      diagnostics: [],
      nodes: Object.fromEntries(
        [health('enc', 'self'), health('b', 'upstream'), health('a', 'self'), health('live')].map((h) => [
          h.nodeId,
          h
        ])
      )
    })
    const isOutput = (id: string) => id !== 'enc'
    expect(heldOutputs(snapshot('running'), isOutput)).toEqual(['a'])
    expect(heldOutputs(snapshot('idle'), isOutput)).toEqual([])
    expect(heldOutputs(null, isOutput)).toEqual([])
  })
})
