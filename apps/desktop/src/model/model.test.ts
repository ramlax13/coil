import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import { blocks, encodeBlock, fileInput, rtmpListenInput, rtmpOutput } from '@coil/blocks'
import { parseDoc } from '@coil/schema'
import { canConnect, emptyDoc, fromDoc, newNode, nextNodeId, slotFor, toDoc } from './doc'
import type { FlowNode } from './doc'
import { defaultConfig, fieldErrors, fieldsOf } from './fields'
import {
  appendHistory,
  duration,
  formatLevel,
  hasChanges,
  meterFraction,
  sparkline,
  statsLine
} from './health'
import type { History } from './health'
import { summarize } from './summary'

const node = (blockType: string, id: string, x = 0, y = 0): FlowNode => ({
  id,
  type: 'block',
  position: { x, y },
  data: { blockType, config: {} }
})
const edge = (source: string, target: string): Edge => ({ id: `${source}-${target}`, source, target })

describe('generated forms', () => {
  it('derives every field of every block, each with a human title', () => {
    for (const block of blocks) {
      const fields = fieldsOf(block)
      expect(fields.length, block.type).toBeGreaterThan(0)
      for (const f of fields) {
        expect(f.title, `${block.type}.${f.key}`).toMatch(/^[A-Z]/)
        expect(f.title, `${block.type}.${f.key}`).not.toBe(f.key)
      }
    }
  })

  it('picks the right input for each kind of value', () => {
    const kinds = (block: (typeof blocks)[number]) =>
      Object.fromEntries(fieldsOf(block).map((f) => [f.key, f.kind]))
    expect(kinds(encodeBlock)).toEqual({
      width: 'number',
      height: 'number',
      fit: 'select',
      fps: 'select',
      frameRateConversion: 'select',
      videoCodec: 'select',
      hardware: 'select',
      videoBitrateKbps: 'number',
      preset: 'select',
      keyframeIntervalSec: 'number',
      audioBitrateKbps: 'select',
      slateText: 'text',
      slateImage: 'path',
      slateBeforeStart: 'boolean'
    })
    expect(kinds(fileInput)).toEqual({
      path: 'path',
      loop: 'boolean',
      audioTracks: 'tracks',
      allowSilentVideo: 'boolean'
    })
    expect(kinds(rtmpListenInput)).toEqual({
      port: 'number',
      exposure: 'select',
      streamKey: 'secret',
      audioTrackCount: 'number'
    })
    expect(kinds(rtmpOutput)).toEqual({
      url: 'text',
      streamKey: 'secret',
      backupUrl: 'text',
      audioTrack: 'number'
    })
  })

  it('carries choices, ranges, defaults and required-ness from the schema', () => {
    const byKey = Object.fromEntries(fieldsOf(encodeBlock).map((f) => [f.key, f]))
    expect(byKey.fps).toMatchObject({
      options: [23.976, 24, 25, 29.97, 30, 50, 59.94, 60],
      default: 30,
      required: false
    })
    // Stored values stay terse; the form shows what they mean.
    expect(byKey.videoCodec).toMatchObject({ options: ['h264', 'hevc'], labels: { hevc: 'H.265 (HEVC)' } })
    expect(byKey.videoBitrateKbps).toMatchObject({ min: 200, max: 50000, integer: true, default: 4500 })
    expect(byKey.preset?.options).toContain('veryfast')
    const file = Object.fromEntries(fieldsOf(fileInput).map((f) => [f.key, f]))
    expect(file.path).toMatchObject({ required: true, pathKind: 'file' })
    expect(file.path?.default).toBeUndefined()
  })

  it('writes defaults into a new block and reports what is still missing', () => {
    expect(defaultConfig(encodeBlock)).toEqual(encodeBlock.config.parse({}))
    expect(defaultConfig(fileInput)).toEqual({ loop: true, audioTracks: '1', allowSilentVideo: false })
    expect(Object.keys(fieldErrors(fileInput, defaultConfig(fileInput)))).toEqual(['path'])
    expect(fieldErrors(fileInput, { path: 'C:\\a.mp4', loop: true })).toEqual({})
    expect(fieldErrors(encodeBlock, { ...defaultConfig(encodeBlock), width: 1281 })).toHaveProperty('width')
  })
})

describe('canvas rules', () => {
  const nodes = [
    node('input.file', 'file1'),
    node('input.file', 'file2'),
    node('process.encode', 'encode1'),
    node('process.encode', 'encode2'),
    node('output.rtmp', 'rtmp1')
  ]

  it('allows left-to-right connections', () => {
    expect(canConnect(nodes, [], 'file1', 'encode1')).toBe(true)
    expect(canConnect(nodes, [], 'encode1', 'rtmp1')).toBe(true)
    expect(canConnect(nodes, [], 'file1', 'rtmp1')).toBe(true)
    expect(canConnect(nodes, [], 'encode1', 'encode2')).toBe(true)
  })

  it('refuses connections the compiler would reject', () => {
    expect(canConnect(nodes, [], 'rtmp1', 'encode1')).toBe(false) // out of an output
    expect(canConnect(nodes, [], 'encode1', 'file1')).toBe(false) // into an input
    expect(canConnect(nodes, [], 'encode1', 'encode1')).toBe(false) // to itself
    expect(canConnect(nodes, [edge('file1', 'encode1')], 'file2', 'encode1')).toBe(false) // second input
    expect(canConnect(nodes, [edge('encode1', 'encode2')], 'encode2', 'encode1')).toBe(false) // a loop
    expect(canConnect(nodes, [], 'file1', null)).toBe(false)
    expect(canConnect(nodes, [], 'ghost', 'encode1')).toBe(false)
  })

  it('agrees with the compiler: whatever it lets through compiles without a graph error', () => {
    // Fan-out from one encoder is fine; the same output twice is not.
    const edges = [edge('file1', 'encode1'), edge('encode1', 'rtmp1')]
    expect(canConnect(nodes, edges, 'encode1', 'encode2')).toBe(true)
    expect(canConnect(nodes, edges, 'file2', 'rtmp1')).toBe(false)
  })

  it('gives new blocks short readable ids', () => {
    expect(nextNodeId('input.file', [])).toBe('file1')
    expect(nextNodeId('input.file', ['file1', 'file2'])).toBe('file3')
    expect(nextNodeId('input.rtmpListen', ['file1'])).toBe('rtmplisten1')
    expect(newNode('output.hls', { x: 1, y: 2 }, [])?.id).toBe('hls1')
    expect(newNode('nope.nothing', { x: 0, y: 0 }, [])).toBeNull()
  })

  it('lays palette-added blocks out in columns without overlap', () => {
    expect(slotFor([], 'input')).toEqual({ x: 0, y: 0 })
    const placed = [
      node('input.file', 'a', 0, 0),
      node('input.file', 'b', 0, 150),
      node('output.rtmp', 'c', 960, 0)
    ]
    expect(slotFor(placed, 'input')).toEqual({ x: 0, y: 300 })
    expect(slotFor(placed, 'filter')).toEqual({ x: 320, y: 0 })
    expect(slotFor(placed, 'process')).toEqual({ x: 640, y: 0 })
    expect(slotFor(placed, 'output')).toEqual({ x: 960, y: 150 })
  })

  it('lets picture and sound blocks sit between a stream and an encoder, and nowhere else', () => {
    const chain = [...nodes, node('filter.text', 'text1'), node('filter.loudness', 'loudness1')]
    expect(canConnect(chain, [], 'file1', 'text1')).toBe(true)
    expect(canConnect(chain, [], 'text1', 'loudness1')).toBe(true)
    expect(canConnect(chain, [], 'loudness1', 'encode1')).toBe(true)
    expect(canConnect(chain, [], 'encode1', 'text1')).toBe(true) // after one encoder, before the next
    // Straight into an output there would be nothing to turn the pictures back into a stream.
    expect(canConnect(chain, [], 'text1', 'rtmp1')).toBe(false)
  })
})

describe('documents', () => {
  it('round-trips the canvas through the pipeline document format', () => {
    const doc = emptyDoc()
    doc.meta.name = 'Friday show'
    doc.nodes = [
      {
        ...node('input.file', 'file1', 10.4, 20.6),
        data: { blockType: 'input.file', config: { path: 'C:\\a.mp4', loop: true } }
      },
      node('output.hls', 'hls1', 640, 0)
    ]
    doc.edges = [edge('file1', 'hls1')]

    const raw = toDoc(doc)
    expect(parseDoc(raw).ok).toBe(true) // what the editor saves is what the engine accepts
    const back = fromDoc(JSON.parse(JSON.stringify(raw)))
    expect(back.ok).toBe(true)
    if (back.ok) {
      expect(back.doc.meta).toEqual(doc.meta)
      expect(back.doc.nodes.map((n) => [n.id, n.data.blockType, n.position])).toEqual([
        ['file1', 'input.file', { x: 10, y: 21 }],
        ['hls1', 'output.hls', { x: 640, y: 0 }]
      ])
      expect(back.doc.edges).toEqual(doc.edges)
    }
  })

  it('explains why a file is not a pipeline', () => {
    expect(fromDoc({ hello: 'world' })).toMatchObject({ ok: false })
    expect(fromDoc('nope')).toMatchObject({ ok: false })
    const newer = fromDoc({ schemaVersion: 99, id: 'x' })
    expect(newer.ok === false && newer.error).toMatch(/newer version/)
  })
})

describe('presentation', () => {
  it('summarizes a block in one line', () => {
    expect(summarize('input.file', { path: 'C:\\videos\\show.mp4' })).toBe('show.mp4')
    expect(summarize('input.file', { path: '/home/me/show.mp4' })).toBe('show.mp4')
    expect(summarize('input.file', {})).toBe('No file chosen')
    expect(summarize('process.encode', defaultConfig(encodeBlock))).toBe('1280×720 · 30 fps · 4500 kbps')
    expect(summarize('output.rtmp', { url: 'rtmp://live.twitch.tv/app' })).toBe('live.twitch.tv/app')
    expect(summarize('output.hls', { dir: 'D:\\streams\\friday\\hls' })).toBe('…/friday/hls')
    expect(summarize('output.hls', { dir: 'D:\\hls' })).toBe('D:\\hls')
  })

  it('has a one-line summary for every block, even before it is configured', () => {
    for (const block of blocks) {
      expect(summarize(block.type, {}), block.type).toEqual(expect.any(String))
      expect(summarize(block.type, defaultConfig(block)), block.type).not.toMatch(/undefined|NaN|\[object/)
    }
    expect(summarize('filter.text', { text: 'Back in 5' })).toBe('Back in 5')
    expect(summarize('filter.audioLevel', { gainDb: 6, mute: false })).toBe('+6 dB')
    expect(
      summarize('process.encode', { ...defaultConfig(encodeBlock), videoCodec: 'hevc', hardware: 'nvidia' })
    ).toBe('1280×720 · 30 fps · 4500 kbps · H.265 · GPU')
  })

  it('never puts a key into a summary', () => {
    const text = summarize('output.rtmp', {
      url: 'rtmp://live.twitch.tv/app',
      streamKey: { $secret: 'rtmp1_streamKey' }
    })
    expect(text).not.toContain('streamKey')
  })

  it('formats stats and durations', () => {
    expect(statsLine({ outTimeMs: 1, fps: 29.97, bitrateKbps: 4499.6 })).toBe('30 fps · 4500 kbps')
    expect(statsLine({ outTimeMs: 1, fps: 0 })).toBe('')
    expect(statsLine(undefined)).toBe('')
    expect(duration(5_000)).toBe('5s')
    expect(duration(125_000)).toBe('2m 05s')
    expect(duration(3_725_000)).toBe('1h 02m')
  })

  it('keeps a bitrate history per block, one reading a second, dropped when the pipeline stops', () => {
    const snap = (status: 'running' | 'idle', nodes: Record<string, [string, number?]>) =>
      ({
        revision: 1,
        status,
        workers: [],
        ingests: [],
        diagnostics: [],
        nodes: Object.fromEntries(
          Object.entries(nodes).map(([id, [state, kbps]]) => [
            id,
            {
              nodeId: id,
              state,
              ...(kbps !== undefined ? { stats: { outTimeMs: 1, bitrateKbps: kbps } } : {})
            }
          ])
        )
      }) as Parameters<typeof appendHistory>[1]

    let history: History = {}
    history = appendHistory(history, snap('running', { enc: ['running', 3000], rec: ['running'] }), 1000)
    history = appendHistory(history, snap('running', { enc: ['running', 3100] }), 1200) // same second
    history = appendHistory(history, snap('running', { enc: ['backoff', 3100] }), 2000)
    history = appendHistory(history, snap('running', { enc: ['running', 2900] }), 3000)
    // A restart is a dip to zero, not a gap. A block that never reports a bitrate gets no graph.
    expect(history).toEqual({
      enc: [
        { at: 1000, kbps: 3000 },
        { at: 2000, kbps: 0 },
        { at: 3000, kbps: 2900 }
      ]
    })
    for (let t = 4; t < 400; t++)
      history = appendHistory(history, snap('running', { enc: ['running', t] }), t * 1000)
    expect(history.enc).toHaveLength(300)
    expect(appendHistory(history, snap('idle', {}), 500_000)).toEqual({})
  })

  it('draws graphs and meters to scale', () => {
    expect(sparkline([0, 50, 100], 100, 12)).toBe('0.0,11.0 50.0,6.0 100.0,1.0')
    expect(sparkline([5], 100, 12)).toBe('')
    expect(meterFraction(0)).toBe(1)
    expect(meterFraction(-60)).toBe(0)
    expect(meterFraction(-18)).toBeCloseTo(0.7)
    expect(meterFraction(3)).toBe(1)
    expect(meterFraction(-90)).toBe(0)
    expect(meterFraction(null)).toBe(0)
    expect(formatLevel(-21.14)).toBe('−21.1')
    expect(formatLevel(null)).toBe('–')
  })

  it('knows when a diff changes nothing', () => {
    const none = {
      start: [],
      stop: [],
      restart: [],
      unchanged: [],
      hub: { addPaths: [], removePaths: [], changePaths: [], listenersChange: false },
      interruptedNodeIds: []
    }
    expect(hasChanges(undefined)).toBe(false)
    expect(hasChanges(none)).toBe(false)
    expect(hasChanges({ ...none, hub: { ...none.hub, listenersChange: true } })).toBe(true)
    expect(
      hasChanges({ ...none, stop: [{ id: 'egress:a', kind: 'egress', label: 'A', nodeIds: ['a'] }] })
    ).toBe(true)
  })
})
