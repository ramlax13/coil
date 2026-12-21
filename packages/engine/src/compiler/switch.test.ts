import { describe, expect, it } from 'vitest'
import { displayArgv, resolveArgv } from '../plan/resolve'
import { diffPlans } from '../reconciler/diff'
import { compile } from './compile'
import { doc } from './testing'
import type { NodeInput } from './testing'

const ingest = (id: string, config: Record<string, unknown> = {}): NodeInput => ({
  id,
  type: 'input.rtmpListen',
  config: { streamKey: { $secret: `${id}_key` }, ...config }
})
const sw = (config: Record<string, unknown> = {}): NodeInput => ({
  id: 'sw',
  type: 'switch.failover',
  config
})
const enc = (id = 'enc', config: Record<string, unknown> = {}): NodeInput => ({
  id,
  type: 'process.encode',
  config
})
const out = (id = 'out'): NodeInput => ({
  id,
  type: 'output.rtmp',
  config: { url: 'rtmp://live.example.com/app' }
})

/** Build a doc whose edges may name a target handle: "a>sw:backup". */
const wired = (nodes: NodeInput[], edges: string[]) => {
  const d = doc(nodes, [])
  d.edges = edges.map((e, i) => {
    const [source, rest] = e.split('>') as [string, string]
    const [target, targetHandle] = rest.split(':') as [string, string | undefined]
    return { id: `e${i}`, source, target, ...(targetHandle ? { targetHandle } : {}) }
  })
  return d
}
const codes = (plan: ReturnType<typeof compile>) =>
  plan.diagnostics.map((d) => `${d.severity}:${d.code}:${d.nodeId}`)
const workerOf = (plan: ReturnType<typeof compile>, id: string) => plan.workers.find((w) => w.id === id)!

const basic = () =>
  compile(
    wired(
      [ingest('cam'), ingest('spare'), sw(), enc(), out()],
      ['cam>sw:main', 'spare>sw:backup', 'sw>enc', 'enc>out']
    )
  )

describe('a Backup switch', () => {
  it('adds no process and no hub stream: the encoder after it is the one that is switched', () => {
    const plan = basic()
    expect(plan.diagnostics).toEqual([])
    expect(plan.workers.map((w) => w.id)).toEqual(['encode:enc', 'egress:out'])
    expect(plan.hubPaths.map((p) => p.name)).toEqual(['src/cam', 'src/spare', 'stage/enc'])
    expect(plan.switches).toEqual([
      {
        nodeId: 'sw',
        main: 'src/cam',
        backup: 'src/spare',
        mode: 'auto',
        switchAfterSec: 3,
        returnAfterSec: 10
      }
    ])
    // Compiled for main; the engine may point it at the backup.
    expect(workerOf(plan, 'encode:enc')).toMatchObject({
      reads: 'src/cam',
      backupReads: 'src/spare',
      switch: 'sw'
    })
    expect(displayArgv(workerOf(plan, 'encode:enc').argv).join(' ')).toContain('rtsp://<hub>/src/cam')
    // The output reads the encoder as always and knows nothing of the switch.
    expect(workerOf(plan, 'egress:out').switch).toBeUndefined()
  })

  it.each(['input.udp', 'input.srtListen', 'input.srtCaller'])(
    'retains the common clock of %s on a switch with an RTMP standby',
    (type) => {
      const input =
        type === 'input.srtCaller'
          ? { id: 'cam', type, config: { host: '127.0.0.1', port: 3000 } }
          : type === 'input.udp'
            ? { id: 'cam', type, config: { port: 3000 } }
            : { ...ingest('cam'), type, config: { ...ingest('cam').config, port: 3000 } }
      const plan = compile(
        wired(
          [input, ingest('spare'), sw(), enc(), out()],
          ['cam>sw:main', 'spare>sw:backup', 'sw>enc', 'enc>out']
        )
      )
      expect(plan.diagnostics.filter((d) => d.severity === 'error')).toEqual([])
      const worker = workerOf(plan, 'encode:enc')
      const hub = { ports: { rtsp: 8554, rtmp: 1935, srt: 8890 }, user: 'u', pass: 'p' }
      const main = resolveArgv(worker.argv, { hub, secrets: {} }).argv
      const backup = resolveArgv(worker.argv, { hub, secrets: {}, redirect: { 'src/cam': 'src/spare' } }).argv
      expect(worker.needs).toContain('protocol:srt')
      expect(main).not.toContain('-use_wallclock_as_timestamps')
      expect(main[main.indexOf('-i') + 1]).toBe('srt://127.0.0.1:8890?streamid=read:src/cam:u:p')
      expect(backup.join(' ')).toBe(main.join(' ').replace('src/cam', 'src/spare'))
      expect(main.at(-1)).toBe('rtsp://u:p@127.0.0.1:8554/stage/enc')
    }
  )

  it('keeps both sources available to the encoder while they are away', () => {
    const paths = Object.fromEntries(basic().hubPaths.map((p) => [p.name, p.alwaysAvailable]))
    expect(paths).toEqual({ 'src/cam': true, 'src/spare': true, 'stage/enc': true })
  })

  it('is pointed at its backup by redirecting what the command reads, and nothing else', () => {
    const { argv } = workerOf(basic(), 'encode:enc')
    const hub = { ports: { rtsp: 8554, rtmp: 1935, srt: 8890 }, user: 'u', pass: 'p' }
    const onMain = resolveArgv(argv, { hub, secrets: {} }).argv.join(' ')
    const onBackup = resolveArgv(argv, { hub, secrets: {}, redirect: { 'src/cam': 'src/spare' } }).argv.join(
      ' '
    )
    expect(onMain).toContain('127.0.0.1:8554/src/cam')
    expect(onBackup).toContain('127.0.0.1:8554/src/spare')
    // Same command otherwise, and it still publishes its own stage.
    expect(onBackup).toBe(onMain.replace('/src/cam', '/src/spare'))
    expect(onBackup).toContain('/stage/enc')
  })

  it('does not change a reader when only its timing or hold is edited', () => {
    const before = basic()
    const after = compile(
      wired(
        [ingest('cam'), ingest('spare'), sw({ mode: 'backup', switchAfterSec: 8 }), enc(), out()],
        ['cam>sw:main', 'spare>sw:backup', 'sw>enc', 'enc>out']
      )
    )
    // The switch can be flipped by hand on a running pipeline without restarting anything itself.
    expect(after.workers.map((w) => w.specHash)).toEqual(before.workers.map((w) => w.specHash))
    expect(after.switches![0]).toMatchObject({ mode: 'backup', switchAfterSec: 8 })
  })

  it('still counts as a change to apply, so the editor offers it on a running pipeline', () => {
    const identified = (plan: ReturnType<typeof compile>) => ({
      plan,
      workerHashes: Object.fromEntries(plan.workers.map((w) => [w.id, w.specHash])),
      pathHashes: Object.fromEntries(plan.hubPaths.map((p) => [p.name, p.name])),
      listenerKey: 'same'
    })
    const held = compile(
      wired(
        [ingest('cam'), ingest('spare'), sw({ mode: 'backup' }), enc(), out()],
        ['cam>sw:main', 'spare>sw:backup', 'sw>enc', 'enc>out']
      )
    )
    const diff = diffPlans(identified(basic()), identified(held))
    expect(diff).toMatchObject({ start: [], stop: [], restart: [], switches: ['sw'] })
    expect(diffPlans(identified(basic()), identified(basic())).switches).toBeUndefined()
  })

  it('reads handles, and without them takes the first connection as main', () => {
    const swapped = compile(
      wired(
        [ingest('cam'), ingest('spare'), sw(), enc(), out()],
        ['spare>sw:backup', 'cam>sw:main', 'sw>enc', 'enc>out']
      )
    )
    expect(swapped.switches![0]).toMatchObject({ main: 'src/cam', backup: 'src/spare' })
    const bare = compile(
      doc([ingest('cam'), ingest('spare'), sw(), enc(), out()], ['cam>sw', 'spare>sw', 'sw>enc', 'enc>out'])
    )
    expect(bare.switches![0]).toMatchObject({ main: 'src/cam', backup: 'src/spare' })
  })

  it('can take an encoder as a source, and feed picture blocks, several encoders and outputs', () => {
    const title: NodeInput = { id: 'title', type: 'filter.text', config: { text: 'Live' } }
    const plan = compile(
      wired(
        [ingest('cam'), ingest('spare'), enc('pre'), sw(), title, enc('a'), enc('b'), out('o1'), out('o2')],
        ['cam>sw:main', 'spare>pre', 'pre>sw:backup', 'sw>title', 'title>a', 'sw>b', 'a>o1', 'b>o2']
      )
    )
    expect(plan.diagnostics).toEqual([])
    expect(plan.switches![0]).toMatchObject({ main: 'src/cam', backup: 'stage/pre' })
    for (const id of ['encode:a', 'encode:b']) {
      expect(workerOf(plan, id)).toMatchObject({ reads: 'src/cam', backupReads: 'stage/pre', switch: 'sw' })
    }
    // The encoder that feeds the backup is an ordinary encoder.
    expect(workerOf(plan, 'encode:pre').switch).toBeUndefined()
    expect(workerOf(plan, 'encode:a').nodeIds).toEqual(['title', 'a'])
  })

  it('warns that an output straight after it will reconnect on every switch', () => {
    const plan = compile(
      wired([ingest('cam'), ingest('spare'), sw(), out()], ['cam>sw:main', 'spare>sw:backup', 'sw>out'])
    )
    expect(codes(plan)).toEqual(['warning:switch.noEncoder:out'])
    expect(workerOf(plan, 'egress:out')).toMatchObject({
      reads: 'src/cam',
      backupReads: 'src/spare',
      switch: 'sw'
    })
  })

  it('with only a main source passes it on, and says there is nothing to switch to', () => {
    const plan = compile(wired([ingest('cam'), sw(), enc(), out()], ['cam>sw:main', 'sw>enc', 'enc>out']))
    expect(codes(plan)).toEqual(['warning:switch.noBackup:sw'])
    expect(plan.switches).toBeUndefined()
    expect(workerOf(plan, 'encode:enc')).toMatchObject({ reads: 'src/cam' })
    expect(workerOf(plan, 'encode:enc').backupReads).toBeUndefined()
  })

  it('needs both sources to carry the same number of audio tracks', () => {
    const plan = compile(
      wired(
        [ingest('cam', { audioTrackCount: 2 }), ingest('spare'), sw(), enc(), out()],
        ['cam>sw:main', 'spare>sw:backup', 'sw>enc', 'enc>out']
      )
    )
    expect(codes(plan)).toEqual(['error:switch.trackMismatch:sw'])
    expect(plan.workers).toEqual([])
  })

  it('asks the hub for H.265 if either source might be H.265', () => {
    const plan = compile(
      wired(
        [ingest('cam'), ingest('spare'), enc('pre', { videoCodec: 'hevc' }), sw(), out()],
        ['cam>sw:main', 'spare>pre', 'pre>sw:backup', 'sw>out']
      )
    )
    const argv = displayArgv(workerOf(plan, 'egress:out').argv)
    expect(argv[argv.indexOf('-rtmp_enhanced_codecs') + 1]).toBe('hvc1')
  })

  it('refuses what cannot work: a third source, a picture block as a source, a switch feeding itself', () => {
    const third = compile(
      wired(
        [ingest('a'), ingest('b'), ingest('c'), sw(), enc(), out()],
        ['a>sw:main', 'b>sw:backup', 'c>sw:backup', 'sw>enc', 'enc>out']
      )
    )
    expect(codes(third)).toContain('error:graph.multipleInputs:sw')

    const crop: NodeInput = { id: 'crop', type: 'filter.crop', config: { aspect: '9:16' } }
    const filtered = compile(
      wired(
        [ingest('a'), crop, ingest('b'), sw(), enc(), out()],
        ['a>crop', 'crop>sw:main', 'b>sw:backup', 'sw>enc', 'enc>out']
      )
    )
    expect(codes(filtered)).toContain('error:graph.badConnection:sw')

    // The encoder after the switch as the switch's own backup: its stand-in would be itself.
    const loop = compile(
      wired([ingest('a'), sw(), enc(), out()], ['a>sw:main', 'sw>enc', 'enc>sw:backup', 'enc>out'])
    )
    expect(codes(loop)).toContain('error:graph.cycle:sw')
  })

  it('checks the backup independently and requires both media tracks', () => {
    const plan = compile(
      wired(
        [ingest('cam'), ingest('spare'), sw({ verifyBackup: true, faultAfterSec: 4 }), enc(), out()],
        ['cam>sw:main', 'spare>sw:backup', 'sw>enc', 'enc>out']
      )
    )
    expect(plan.diagnostics).toEqual([])
    expect(plan.switches![0]?.watcher).toBeUndefined()
    expect(plan.switches![0]?.standby).toEqual({ watcher: 'watch:backup:sw', checkSec: 4 })
    const standby = workerOf(plan, 'watch:backup:sw')
    expect(standby.reads).toBe('src/spare')
    expect(standby.switch).toBeUndefined()
    expect(standby.alarmTiming).toEqual({ blackAfterSec: 4, frozenAfterSec: 4 })
    expect(displayArgv(standby.argv).join(' ')).toContain('-map 0:v:0 -map 0:a:0 ')
  })

  it('set to act on a bad picture or sound, gets a watcher on its main source and nothing else', () => {
    const plan = compile(
      wired(
        [ingest('cam'), ingest('spare'), sw({ switchOnFaults: true, faultAfterSec: 4 }), enc(), out()],
        ['cam>sw:main', 'spare>sw:backup', 'sw>enc', 'enc>out']
      )
    )
    expect(plan.diagnostics).toEqual([])
    expect(plan.workers.map((w) => w.id)).toEqual(['encode:enc', 'egress:out', 'watch:sw'])
    const watcher = workerOf(plan, 'watch:sw')
    // It always watches main, whichever source is on air: that is how the switch knows main is good again.
    expect(watcher).toMatchObject({ reads: 'src/cam', watch: true, nodeIds: ['sw'] })
    expect(watcher.switch).toBeUndefined()
    const argv = displayArgv(watcher.argv)
    expect(argv.join(' ')).toContain('rtsp://<hub>/src/cam')
    expect(argv[argv.indexOf('-vf') + 1]).toContain('blackdetect=d=4')
    expect(argv[argv.indexOf('-vf') + 1]).toContain('freezedetect=n=0.003:d=4')
    expect(argv[argv.indexOf('-af') + 1]).toBe('silencedetect=n=-50dB:d=4')
    expect(plan.switches![0]).toMatchObject({ watcher: 'watch:sw' })
    // Off, which is the default, there is no such process.
    expect(basic().workers.map((w) => w.id)).toEqual(['encode:enc', 'egress:out'])
    expect(basic().switches![0]!.watcher).toBeUndefined()
  })
})
