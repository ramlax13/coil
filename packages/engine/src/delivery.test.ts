import { describe, expect, it } from 'vitest'
import { compile } from './compiler/compile'
import { doc } from './compiler/testing'
import { deliveryOf } from './delivery'
import type { DeliveryContext } from './delivery'
import { observeFlow } from './hub/flow'

const pipeline = doc(
  [
    { id: 'a', type: 'input.srtListen', config: { streamKey: { $secret: 'a' } } },
    { id: 'b', type: 'input.rtmpListen', config: { streamKey: { $secret: 'b' } } },
    { id: 'take', type: 'switch.failover' },
    { id: 'enc', type: 'process.encode' },
    { id: 'send', type: 'output.rtmp', config: { url: 'rtmp://127.0.0.1/live/program' } },
    { id: 'watch', type: 'output.alarm' },
    { id: 'serve', type: 'output.srtListen', config: { streamKey: { $secret: 'read' }, exposure: 'local' } }
  ],
  ['a>take', 'b>take', 'take>enc', 'enc>send', 'enc>watch', 'enc>serve']
)

pipeline.edges[0]!.targetHandle = 'main'
pipeline.edges[1]!.targetHandle = 'backup'

function scenario() {
  const plan = compile(pipeline)
  expect(plan.diagnostics.filter((d) => d.severity === 'error')).toEqual([])
  const flows = new Map(
    plan.hubPaths.map((path) => [path.name, observeFlow(undefined, { online: true, bytesReceived: 100 }, 0)])
  )
  const ctx: DeliveryContext = {
    doc: pipeline,
    plan,
    flows,
    nodes: { send: { nodeId: 'send', state: 'running' }, serve: { nodeId: 'serve', state: 'running' } },
    fresh: true,
    sourceQuietMs: 1500,
    backupSwitch: () => false,
    backupServers: new Set()
  }
  return { ctx, flows }
}

describe('the applied outputs', () => {
  it('excludes observers and follows the selected program back through its encoder', () => {
    const { ctx, flows } = scenario()
    expect(deliveryOf(ctx).map((o) => [o.nodeId, o.state])).toEqual([
      ['send', 'running'],
      ['serve', 'running']
    ])
    flows.set('src/a', observeFlow(undefined, { online: false, bytesReceived: 0 }, 10))
    expect(deliveryOf(ctx).map((o) => o.state)).toEqual(['fallback', 'fallback'])
    ctx.backupSwitch = () => true
    expect(deliveryOf(ctx).map((o) => o.state)).toEqual(['backup', 'backup'])
    ctx.backupServers = new Set(['egress:send'])
    expect(deliveryOf(ctx)[0]).toMatchObject({ backupServer: true, backupSource: true })
    ctx.fresh = false
    expect(deliveryOf(ctx).map((o) => o.state)).toEqual(['unknown', 'unknown'])
  })
  it('does not report a healthy route while a selected feed fails its picture check', () => {
    const { ctx } = scenario()
    ctx.nodes = {
      ...ctx.nodes,
      take: {
        nodeId: 'take',
        state: 'waiting',
        selection: { active: 'main', mode: 'auto', mainReady: false, backupReady: false }
      }
    }
    expect(deliveryOf(ctx).map((o) => o.state)).toEqual(['sourceFault', 'sourceFault'])
  })
  it('distinguishes a held output, a network retry, stalled packets and a stalled writer', () => {
    const { ctx, flows } = scenario()
    ctx.nodes = {
      send: { nodeId: 'send', state: 'stopped', off: 'self' },
      serve: { nodeId: 'serve', state: 'running' }
    }
    expect(deliveryOf(ctx).map((o) => o.state)).toEqual(['held', 'running'])
    ctx.nodes = { ...ctx.nodes, send: { nodeId: 'send', state: 'backoff' } }
    flows.set('src/a', observeFlow(flows.get('src/a'), { online: true, bytesReceived: 100 }, 2000))
    expect(deliveryOf(ctx).map((o) => o.state)).toEqual(['retrying', 'stalled'])
    ctx.nodes = {
      ...ctx.nodes,
      send: { nodeId: 'send', state: 'running', stats: { outTimeMs: 4000, progressAgeMs: 4000 } }
    }
    flows.set('src/a', observeFlow(undefined, { online: false, bytesReceived: 0 }, 3000))
    expect(deliveryOf(ctx).map((o) => o.state)).toEqual(['stalled', 'fallback'])
  })
})
