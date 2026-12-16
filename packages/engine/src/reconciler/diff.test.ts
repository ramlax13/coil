import { describe, expect, it } from 'vitest'
import type { PipelineDoc, RunPlan } from '@coil/schema'
import { compile, hashOf } from '../compiler/compile'
import { doc } from '../compiler/testing'
import { secretsUsedBy } from '../plan/resolve'
import { diffPlans } from './diff'
import type { IdentifiedPlan } from './diff'

/** Identify a plan the way the engine does, minus runtime detail: spec hash plus secret values. */
function identify(
  plan: RunPlan,
  secrets: Record<string, string> = {},
  listenerKey = 'local'
): IdentifiedPlan {
  return {
    plan,
    workerHashes: Object.fromEntries(
      plan.workers.map((w) => [w.id, hashOf([w.specHash, secretsUsedBy(w).map((id) => secrets[id])])])
    ),
    pathHashes: Object.fromEntries(plan.hubPaths.map((p) => [p.name, hashOf(p)])),
    listenerKey
  }
}
const identified = (d: PipelineDoc) => identify(compile(d))
const ids = (refs: { id: string }[]) => refs.map((r) => r.id)

const obs = { id: 'obs', type: 'input.rtmpListen', config: { streamKey: { $secret: 'k' } } }
const enc = (config: Record<string, unknown> = {}) => ({ id: 'enc', type: 'process.encode', config })
const out = (id: string, host = 'a.example.com') => ({
  id,
  type: 'output.rtmp',
  config: { url: `rtmp://${host}/app`, streamKey: { $secret: `${id}_key` } }
})

const base = doc([obs, enc(), out('twitch'), out('youtube')], ['obs>enc', 'enc>twitch', 'enc>youtube'])

describe('diffPlans', () => {
  it('starts everything from idle and interrupts nothing', () => {
    const diff = diffPlans(null, identified(base))
    expect(ids(diff.start)).toEqual(['encode:enc', 'egress:twitch', 'egress:youtube'])
    expect(diff.hub.addPaths).toEqual(['src/obs', 'stage/enc'])
    expect(diff.restart).toEqual([])
    expect(diff.stop).toEqual([])
    expect(diff.interruptedNodeIds).toEqual([])
  })

  it('touches nothing when the document did not change', () => {
    const diff = diffPlans(identified(base), identified(base))
    expect(diff.start).toEqual([])
    expect(diff.restart).toEqual([])
    expect(diff.stop).toEqual([])
    expect(ids(diff.unchanged)).toHaveLength(3)
    expect(diff.hub).toEqual({ addPaths: [], removePaths: [], changePaths: [], listenersChange: false })
    expect(diff.interruptedNodeIds).toEqual([])
  })

  it('adding a destination starts only that destination', () => {
    const next = doc(
      [obs, enc(), out('twitch'), out('youtube'), out('kick')],
      ['obs>enc', 'enc>twitch', 'enc>youtube', 'enc>kick']
    )
    const diff = diffPlans(identified(base), identified(next))
    expect(ids(diff.start)).toEqual(['egress:kick'])
    expect(diff.restart).toEqual([])
    expect(ids(diff.unchanged)).toEqual(['encode:enc', 'egress:twitch', 'egress:youtube'])
    expect(diff.interruptedNodeIds).toEqual([])
  })

  it('editing one destination restarts only that destination', () => {
    const next = doc(
      [obs, enc(), out('twitch'), out('youtube', 'b.example.com')],
      ['obs>enc', 'enc>twitch', 'enc>youtube']
    )
    const diff = diffPlans(identified(base), identified(next))
    expect(ids(diff.restart)).toEqual(['egress:youtube'])
    expect(ids(diff.unchanged)).toEqual(['encode:enc', 'egress:twitch'])
    expect(diff.interruptedNodeIds).toEqual(['youtube'])
  })

  it('removing a destination stops only that destination', () => {
    const next = doc([obs, enc(), out('twitch')], ['obs>enc', 'enc>twitch'])
    const diff = diffPlans(identified(base), identified(next))
    expect(ids(diff.stop)).toEqual(['egress:youtube'])
    expect(ids(diff.unchanged)).toEqual(['encode:enc', 'egress:twitch'])
    expect(diff.interruptedNodeIds).toEqual(['youtube'])
  })

  it('changing the encoder restarts the encoder alone but reports its outputs as interrupted', () => {
    const next = doc(
      [obs, enc({ videoBitrateKbps: 6000 }), out('twitch'), out('youtube')],
      ['obs>enc', 'enc>twitch', 'enc>youtube']
    )
    const diff = diffPlans(identified(base), identified(next))
    // Outputs keep their connection through the hub (they see the slate), so they are not restarted…
    expect(ids(diff.restart)).toEqual(['encode:enc'])
    expect(ids(diff.unchanged)).toEqual(['egress:twitch', 'egress:youtube'])
    // …but a viewer does see the interruption, and the UI should say so before applying.
    expect(diff.interruptedNodeIds).toEqual(['enc', 'twitch', 'youtube'])
  })

  it('a format change reconfigures the stage path, since its slate must match', () => {
    const next = doc(
      [obs, enc({ width: 1920, height: 1080 }), out('twitch'), out('youtube')],
      ['obs>enc', 'enc>twitch', 'enc>youtube']
    )
    const diff = diffPlans(identified(base), identified(next))
    expect(diff.hub.changePaths).toEqual(['stage/enc'])
    expect(diff.interruptedNodeIds).toEqual(['enc', 'twitch', 'youtube'])
  })

  it('rotating a stream key restarts the worker that uses it, though its spec is unchanged', () => {
    const plan = compile(base)
    const before = identify(plan, { twitch_key: 'old', youtube_key: 'same' })
    const after = identify(plan, { twitch_key: 'new', youtube_key: 'same' })
    const diff = diffPlans(before, after)
    expect(ids(diff.restart)).toEqual(['egress:twitch'])
    expect(ids(diff.unchanged)).toEqual(['encode:enc', 'egress:youtube'])
  })

  it('follows an interruption through chained stages', () => {
    const chain = (bitrate: number) =>
      doc(
        [
          obs,
          { id: 'hd', type: 'process.encode', config: { videoBitrateKbps: bitrate } },
          { id: 'sd', type: 'process.encode', config: { width: 854, height: 480 } },
          out('a'),
          out('b')
        ],
        ['obs>hd', 'hd>a', 'hd>sd', 'sd>b']
      )
    const diff = diffPlans(identified(chain(4500)), identified(chain(5000)))
    expect(ids(diff.restart)).toEqual(['encode:hd'])
    expect(diff.interruptedNodeIds).toEqual(['a', 'b', 'hd', 'sd'])
  })

  it('a change to the ingest listener interrupts everything', () => {
    const plan = compile(base)
    const diff = diffPlans(identify(plan, {}, '127.0.0.1:1935'), identify(plan, {}, '0.0.0.0:1935'))
    expect(diff.hub.listenersChange).toBe(true)
    expect(diff.interruptedNodeIds).toEqual(['enc', 'obs', 'twitch', 'youtube'])
  })

  it('removes hub paths that are no longer used', () => {
    const next = doc([obs, out('twitch')], ['obs>twitch'])
    const diff = diffPlans(identified(base), identified(next))
    expect(diff.hub.removePaths).toEqual(['stage/enc'])
    expect(ids(diff.stop)).toEqual(['encode:enc', 'egress:youtube'])
    expect(ids(diff.restart)).toEqual(['egress:twitch']) // now reads the source directly
  })
})
