import { describe, expect, it } from 'vitest'
import { buildHubSetup, listenerAddress } from '../hub/config'
import { secretsUsedByPlan } from '../plan/resolve'
import { diffPlans } from '../reconciler/diff'
import { compile } from './compile'
import { doc } from './testing'
import type { NodeInput } from './testing'

const bars: NodeInput = { id: 'bars', type: 'input.testPattern' }
const enc: NodeInput = { id: 'enc', type: 'process.encode' }
const listen = (id = 'feed', config: Record<string, unknown> = {}): NodeInput => ({
  id,
  type: 'output.srtListen',
  config: { streamKey: { $secret: `${id}_key` }, ...config }
})
const runtime = { ports: { rtsp: 5001, rtmp: 5002, srt: 5003, api: 5004 }, user: 'engine', pass: 'internal' }
type User = { user: string; pass: string; ips: string[]; permissions: { action: string; path?: string }[] }

const basic = () => compile(doc([bars, enc, listen()], ['bars>enc', 'enc>feed']))
const errors = (plan: ReturnType<typeof compile>) =>
  plan.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code}:${d.nodeId}`)

describe('an output that receivers call in to', () => {
  it('needs no process: the hub serves it from the stream it is connected to', () => {
    const plan = basic()
    expect(plan.diagnostics).toEqual([])
    expect(plan.workers.map((w) => w.id)).toEqual(['source:bars', 'encode:enc'])
    expect(plan.hubPaths.find((p) => p.name === 'stage/enc')!.serve).toEqual([
      { nodeId: 'feed', protocol: 'srt', exposure: 'lan', port: 8890, key: { $secret: 'feed_key' } }
    ])
    expect([...secretsUsedByPlan(plan).keys()]).toEqual(['feed_key'])
  })

  it('gets a credential that reads its one stream and nothing else, on a listener opened to the network', () => {
    const setup = buildHubSetup({
      paths: basic().hubPaths,
      runtime,
      secrets: { feed_key: 'let-me-in' },
      slateFiles: { 'stage/enc': '/s.mp4' }
    })
    const users = setup.global.authInternalUsers as User[]
    expect(users.find((u) => u.user === 'feed')).toEqual({
      user: 'feed',
      pass: expect.stringMatching(/^sha256:/) as unknown,
      ips: [],
      permissions: [{ action: 'read', path: 'stage/enc' }]
    })
    expect(setup.global.srtAddress).toBe('0.0.0.0:8890')
    // Nothing else moved off loopback, and the engine's own credential still only works from this machine.
    expect(setup.global.rtspAddress).toBe('127.0.0.1:5001')
    expect(setup.global.rtmpAddress).toBe('127.0.0.1:5002')
    expect(users.find((u) => u.user === 'engine')!.ips).toEqual(['127.0.0.1', '::1'])
    expect(listenerAddress({ nodeId: 'feed', port: 8890 }, 'stage/enc', '192.168.1.5', 'let-me-in')).toBe(
      'srt://192.168.1.5:8890?streamid=read:stage/enc:feed:let-me-in'
    )
  })

  it('kept to this computer stays on loopback', () => {
    const plan = compile(
      doc([bars, enc, listen('feed', { exposure: 'local', port: 9100 })], ['bars>enc', 'enc>feed'])
    )
    const setup = buildHubSetup({ paths: plan.hubPaths, runtime, secrets: { feed_key: 'k' }, slateFiles: {} })
    expect(setup.global.srtAddress).toBe('127.0.0.1:9100')
  })

  it('shares the one SRT listener with SRT ingests, so they must agree on port and exposure', () => {
    const ingest = (config: Record<string, unknown>): NodeInput => ({
      id: 'cam',
      type: 'input.srtListen',
      config: { streamKey: { $secret: 'cam_key' }, ...config }
    })
    const agree = compile(
      doc([ingest({ port: 8890, exposure: 'lan' }), enc, listen()], ['cam>enc', 'enc>feed'])
    )
    expect(errors(agree)).toEqual([])
    const differ = compile(
      doc([ingest({ port: 9000, exposure: 'lan' }), enc, listen()], ['cam>enc', 'enc>feed'])
    )
    expect(errors(differ)).toEqual(['ingest.conflict:feed'])
  })

  it('can be several outputs on one stream, each with its own key', () => {
    const plan = compile(doc([bars, enc, listen('a'), listen('b')], ['bars>enc', 'enc>a', 'enc>b']))
    expect(plan.hubPaths.find((p) => p.name === 'stage/enc')!.serve!.map((s) => s.nodeId)).toEqual(['a', 'b'])
  })

  it('cannot hang straight off a switch, which has two streams and no process to choose for it', () => {
    const d = doc(
      [bars, { id: 'spare', type: 'input.testPattern' }, { id: 'sw', type: 'switch.failover' }, listen()],
      ['bars>sw', 'spare>sw', 'sw>feed']
    )
    expect(errors(compile(d))).toEqual(['serve.afterSwitch:feed'])
  })

  it('is a change to apply when added to a running pipeline, though nothing restarts', () => {
    const identified = (plan: ReturnType<typeof compile>) => ({
      plan,
      workerHashes: Object.fromEntries(plan.workers.map((w) => [w.id, w.specHash])),
      pathHashes: Object.fromEntries(plan.hubPaths.map((p) => [p.name, p.name])),
      listenerKey: 'same'
    })
    const before = compile(
      doc(
        [bars, enc, { id: 'rec', type: 'output.record', config: { dir: 'C:\\rec' } }],
        ['bars>enc', 'enc>rec']
      )
    )
    const after = compile(
      doc(
        [bars, enc, { id: 'rec', type: 'output.record', config: { dir: 'C:\\rec' } }, listen()],
        ['bars>enc', 'enc>rec', 'enc>feed']
      )
    )
    const diff = diffPlans(identified(before), identified(after))
    expect(diff).toMatchObject({ start: [], stop: [], restart: [], settings: ['feed'] })
  })
})
