import { describe, expect, it } from 'vitest'
import { compile } from './compiler/compile'
import { doc } from './compiler/testing'
import type { NodeInput } from './compiler/testing'
import { canSwitch, offNodes, RUN_EVERYTHING, softenOff, switchBlocks, withoutOff } from './run'
import type { RunState } from './run'

const bars: NodeInput = { id: 'bars', type: 'input.testPattern' }
const rtmp = (id: string): NodeInput => ({
  id,
  type: 'output.rtmp',
  config: { url: 'rtmp://live.example.com/app' }
})

/** One source, a 1080p branch to two platforms, a vertical branch to a third, and an alarm on the source. */
const show = () =>
  doc(
    [
      bars,
      { id: 'wide', type: 'process.encode' },
      { id: 'crop', type: 'filter.crop' },
      { id: 'tall', type: 'process.encode' },
      rtmp('twitch'),
      rtmp('youtube'),
      rtmp('shorts'),
      { id: 'watch', type: 'output.alarm' }
    ],
    ['bars>wide', 'wide>twitch', 'wide>youtube', 'bars>crop', 'crop>tall', 'tall>shorts', 'bars>watch']
  )

const state = (outputs: RunState['outputs'], overrides: Record<string, boolean> = {}): RunState => ({
  outputs,
  overrides: new Map(Object.entries(overrides))
})
const ids = (plan: ReturnType<typeof compile>) => plan.workers.map((w) => w.id).sort()

describe('which blocks are off', () => {
  it('is none of them when the pipeline is simply started', () => {
    expect(offNodes(show(), RUN_EVERYTHING).size).toBe(0)
  })

  it('holds every output that sends something, and nothing else, when outputs are held', () => {
    const off = offNodes(show(), state('hold'))
    expect(Object.fromEntries(off)).toEqual({ twitch: 'self', youtube: 'self', shorts: 'self' })
    // Inputs and encoders run, so there is something to look at. An alarm only watches: it runs too.
  })

  it('lets one held output be started and leaves the others held', () => {
    const off = offNodes(show(), state('hold', { youtube: true }))
    expect([...off.keys()].sort()).toEqual(['shorts', 'twitch'])
  })

  it('turns off what a stopped encoder feeds, and nothing on any other branch', () => {
    const off = offNodes(show(), state('run', { wide: false }))
    expect(Object.fromEntries(off)).toEqual({ wide: 'self', twitch: 'upstream', youtube: 'upstream' })
  })

  it('keeps a Backup switch on while either of its sources is', () => {
    const backed = doc(
      [
        bars,
        { id: 'a', type: 'process.encode' },
        { id: 'b', type: 'process.encode' },
        { id: 'sw', type: 'switch.failover' },
        { id: 'final', type: 'process.encode' },
        rtmp('out')
      ],
      ['bars>a', 'bars>b', 'a>sw', 'b>sw', 'sw>final', 'final>out']
    )
    expect([...offNodes(backed, state('run', { a: false })).keys()]).toEqual(['a'])
    expect([...offNodes(backed, state('run', { a: false, b: false })).keys()].sort()).toEqual(
      ['a', 'b', 'final', 'out', 'sw'].sort()
    )
  })

  it('offers a stop only on encoders and outputs', () => {
    const d = show()
    expect(['bars', 'crop', 'wide', 'twitch', 'watch'].map((id) => canSwitch(d, id))).toEqual([
      false,
      false,
      true,
      true,
      true
    ])
  })
})

describe('the plan without the blocks that are off', () => {
  it('drops the process of a stopped output and leaves every other process exactly as it was', () => {
    const d = show()
    const full = compile(d)
    const cut = withoutOff(full, offNodes(d, state('run', { twitch: false })))
    expect(ids(cut)).toEqual(ids(full).filter((id) => id !== 'egress:twitch'))
    // Same definition, so the reconciler sees nothing to restart.
    const hashes = (p: typeof full) => Object.fromEntries(p.workers.map((w) => [w.id, w.specHash]))
    expect(hashes(cut)).toEqual(
      Object.fromEntries(Object.entries(hashes(full)).filter(([id]) => id !== 'egress:twitch'))
    )
    // The hub is not reconfigured either: the stream a stopped output would read is still there.
    expect(cut.hubPaths).toEqual(full.hubPaths)
  })

  it('with outputs held, runs sources, encoders and watchers only', () => {
    const d = show()
    const cut = withoutOff(compile(d), offNodes(d, state('hold')))
    expect(ids(cut)).toEqual(['egress:watch', 'encode:tall', 'encode:wide', 'source:bars'])
  })

  it('stops letting receivers in to a listener output that is off, and keeps its stream', () => {
    const d = doc(
      [
        bars,
        { id: 'enc', type: 'process.encode' },
        { id: 'feed', type: 'output.srtListen', config: { streamKey: { $secret: 'feed_key' } } }
      ],
      ['bars>enc', 'enc>feed']
    )
    const full = compile(d)
    expect(full.hubPaths.find((p) => p.name === 'stage/enc')!.serve).toHaveLength(1)
    const cut = withoutOff(full, offNodes(d, state('hold')))
    expect(cut.hubPaths.map((p) => p.name)).toEqual(full.hubPaths.map((p) => p.name))
    expect(cut.hubPaths.find((p) => p.name === 'stage/enc')!.serve).toBeUndefined()
  })
})

describe('starting and stopping blocks', () => {
  it('records what was asked, and ignores blocks that cannot be switched or are not there', () => {
    const d = show()
    const next = switchBlocks(d, RUN_EVERYTHING, { off: ['twitch', 'bars', 'nobody'], on: ['crop'] })
    expect(Object.fromEntries(next.overrides)).toEqual({ twitch: false })
    expect(RUN_EVERYTHING.overrides.size).toBe(0)
  })

  it('"all outputs" ends a hold and starts outputs that were stopped, but not a stopped encoder', () => {
    const d = show()
    const held = switchBlocks(d, state('hold', { youtube: true }), { off: ['shorts', 'wide'] })
    const live = switchBlocks(d, held, { allOutputs: true })
    expect(live.outputs).toBe('run')
    expect(Object.fromEntries(offNodes(d, live))).toEqual({
      wide: 'self',
      twitch: 'upstream',
      youtube: 'upstream'
    })
  })

  it('forgets what was asked of a block that has been deleted', () => {
    const before = switchBlocks(show(), RUN_EVERYTHING, { off: ['twitch'] })
    const without = doc(
      [bars, { id: 'wide', type: 'process.encode' }, rtmp('youtube')],
      ['bars>wide', 'wide>youtube']
    )
    expect(switchBlocks(without, before, {}).overrides.size).toBe(0)
  })
})

describe('an output that is not going to be started', () => {
  const half = (label?: string) =>
    doc(
      [
        bars,
        { id: 'enc', type: 'process.encode' },
        { id: 'out', type: 'output.rtmp', config: {}, ...(label ? { label } : {}) }
      ],
      ['bars>enc', 'enc>out']
    )

  it('stops Start while its settings are incomplete', () => {
    const plan = compile(half())
    expect(plan.workers).toEqual([])
    expect(plan.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code)).toEqual([
      'config.invalid'
    ])
  })

  it('does not stop a look at the rest: it is left out, with a warning', () => {
    const d = half()
    const plan = compile(d, { held: new Set(offNodes(d, state('hold')).keys()) })
    expect(plan.diagnostics.map((x) => `${x.severity}:${x.code}:${x.nodeId}`)).toEqual([
      'warning:config.invalid:out'
    ])
    expect(ids(plan)).toEqual(['encode:enc', 'source:bars'])
  })

  it('has its other pre-start problems turned into warnings that say what they will stop', () => {
    const problems = softenOff(
      [
        { severity: 'error', code: 'preflight.secretMissing', message: 'No stream key', nodeId: 'out' },
        { severity: 'error', code: 'preflight.fileMissing', message: 'No such file', nodeId: 'file' }
      ],
      new Map([['out', 'self' as const]])
    )
    expect(problems.map((p) => p.severity)).toEqual(['warning', 'error'])
    expect(problems[0]!.message).toBe('No stream key (This block cannot start until then.)')
  })
})

describe('a block with a name of its own', () => {
  const named = (label?: string) =>
    doc(
      [
        bars,
        { id: 'enc', type: 'process.encode', ...(label ? { label: 'Main encode' } : {}) },
        { ...rtmp('out'), ...(label ? { label } : {}) }
      ],
      ['bars>enc', 'enc>out']
    )

  it('is called by that name in the plan and in what is said about it', () => {
    const plan = compile(named('Twitch'))
    expect(plan.workers.find((w) => w.id === 'egress:out')!.label).toBe('Twitch')
    expect(plan.workers.find((w) => w.id === 'encode:enc')!.label).toBe('Main encode')
    const broken = compile(
      doc([bars, { id: 'out', type: 'output.rtmp', config: {}, label: 'Twitch' }], ['bars>out'])
    )
    expect(broken.diagnostics.find((d) => d.code === 'config.invalid')!.message).toMatch(/^Twitch: /)
  })

  it('can be renamed without restarting anything: the name is no part of what runs', () => {
    const hashes = (p: ReturnType<typeof compile>) => p.workers.map((w) => [w.id, w.specHash])
    expect(hashes(compile(named('Twitch')))).toEqual(hashes(compile(named())))
    expect(hashes(compile(named('Twitch')))).toEqual(hashes(compile(named('Twitch, main channel'))))
  })

  it('must be a real name: an empty or overlong one is refused', () => {
    expect(() => named('   ')).toThrow()
    expect(() => named('x'.repeat(61))).toThrow()
  })
})
