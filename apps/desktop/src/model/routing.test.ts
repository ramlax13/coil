import { describe, expect, it } from 'vitest'
import type { EngineSnapshot, NodeHealth, PlanDiff } from '@coil/schema'
import { appendHistory, nodeLook } from './health'
import { appliedCanvas, reviewedPlan, routeClass } from './routing'

const clean: PlanDiff = {
  start: [],
  stop: [],
  restart: [],
  unchanged: [],
  interruptedNodeIds: [],
  hub: { addPaths: [], removePaths: [], changePaths: [], listenersChange: false }
}
const state = {
  connected: true,
  meta: { id: 'show' },
  snapshot: { docId: 'show', status: 'running' as const, planId: 'current' },
  plan: { planId: 'current', diff: clean }
}
const live = (nodeId: string): NodeHealth => ({ nodeId, state: 'running' })
const main = { source: 'normal', target: 'take', targetHandle: 'main' }
const spare = { source: 'reserve', target: 'take', targetHandle: 'backup' }
const out = { source: 'take', target: 'encode' }
function route(active: 'main' | 'backup', ready = true) {
  const take: NodeHealth = {
    nodeId: 'take',
    state: active === 'main' ? 'running' : 'degraded',
    selection: { active, mode: 'auto', mainReady: true, backupReady: ready }
  }
  return { normal: live('normal'), reserve: live('reserve'), take, encode: live('encode') }
}

describe('operating the applied graph', () => {
  it('distinguishes a healthy standby from the selected input', () => {
    const nodes = route('main')
    expect(routeClass(main, nodes)).toBe('live')
    expect(routeClass(spare, nodes)).toBe('')
    expect(routeClass(out, nodes)).toBe('live')
  })
  it('shows a selected backup both into and out of the switch, with a distinct label', () => {
    const nodes = route('backup')
    expect(routeClass(main, nodes)).toBe('')
    expect(routeClass(spare, nodes)).toBe('live backup')
    expect(routeClass(out, nodes)).toBe('live backup')
    expect(nodeLook(nodes.take).label).toBe('On backup')
    expect(nodeLook({ ...live('w'), state: 'degraded' }).label).toBe('Struggling')
  })
  it('does not animate an unqualified, unavailable or stopped feed', () => {
    const nodes = route('backup', false)
    expect(routeClass(spare, nodes)).toBe('')
    expect(routeClass(out, nodes)).toBe('')
    const running = route('main')
    running.normal.off = 'self'
    running.encode.state = 'waiting'
    expect(routeClass(main, running)).toBe('')
    expect(routeClass(out, running)).toBe('')
    expect(routeClass(main, {})).toBe('')
  })
  it('prevents a canvas with old, unavailable or unapplied settings from operating live blocks', () => {
    expect(appliedCanvas(state)).toBe(true)
    expect(appliedCanvas({ ...state, connected: false })).toBe(false)
    expect(appliedCanvas({ ...state, meta: { id: 'new' } })).toBe(false)
    expect(appliedCanvas({ ...state, plan: null })).toBe(false)
    expect(appliedCanvas({ ...state, plan: { planId: 'current' } })).toBe(false)
    expect(appliedCanvas({ ...state, plan: { ...state.plan, diff: { ...clean, settings: ['dest'] } } })).toBe(
      false
    )
    expect(
      appliedCanvas({ ...state, plan: { ...state.plan, diff: { ...clean, documentChanged: true } } })
    ).toBe(false)
    expect(reviewedPlan({ ...state, plan: { ...state.plan, planId: 'previous' } })).toBe(false)
    expect(reviewedPlan({ ...state, snapshot: null })).toBe(false)
  })
  it('treats inherited property names as ordinary block IDs during history updates', () => {
    const ids = ['constructor', 'toString', '__proto__']
    const snapshot: EngineSnapshot = {
      revision: 1,
      status: 'running',
      workers: [],
      ingests: [],
      diagnostics: [],
      nodes: Object.fromEntries(
        ids.map((id) => [id, { ...live(id), stats: { outTimeMs: 1, bitrateKbps: 23 } }])
      )
    }
    const first = appendHistory({}, snapshot, 0)
    const second = appendHistory(first, snapshot, 1000)
    for (const id of ids)
      expect(second[id]).toEqual([
        { at: 0, kbps: 23 },
        { at: 1000, kbps: 23 }
      ])
  })
})
