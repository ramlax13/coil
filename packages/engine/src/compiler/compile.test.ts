import { describe, expect, it } from 'vitest'
import { displayArgv } from '../plan/resolve'
import { compile } from './compile'
import { doc } from './testing'
import type { NodeInput } from './testing'

const file = (id = 'file'): NodeInput => ({ id, type: 'input.file', config: { path: '/media/show.mp4' } })
const obs = (id = 'obs', config: Record<string, unknown> = {}): NodeInput => ({
  id,
  type: 'input.rtmpListen',
  config: { streamKey: { $secret: `${id}_key` }, ...config }
})
const encode = (id = 'enc', config: Record<string, unknown> = {}): NodeInput => ({
  id,
  type: 'process.encode',
  config
})
const rtmp = (id: string, host = 'live.example.com'): NodeInput => ({
  id,
  type: 'output.rtmp',
  config: { url: `rtmp://${host}/app`, streamKey: { $secret: `${id}_key` } }
})

const errors = (plan: ReturnType<typeof compile>) => plan.diagnostics.filter((d) => d.severity === 'error')
const codes = (plan: ReturnType<typeof compile>) => plan.diagnostics.map((d) => `${d.severity}:${d.code}`)

describe('compile', () => {
  it('compiles OBS → encoder → two destinations into one encode and two isolated egress workers', () => {
    const plan = compile(
      doc([obs(), encode(), rtmp('twitch'), rtmp('youtube')], ['obs>enc', 'enc>twitch', 'enc>youtube'])
    )
    expect(plan.diagnostics).toEqual([])

    // The ingest needs no process: the hub itself is the listener.
    expect(plan.workers.map((w) => w.id)).toEqual(['encode:enc', 'egress:twitch', 'egress:youtube'])
    expect(plan.hubPaths).toEqual([
      {
        name: 'src/obs',
        nodeId: 'obs',
        kind: 'src',
        alwaysAvailable: true,
        ingest: { protocol: 'rtmp', exposure: 'local', port: 1935, key: { $secret: 'obs_key' } }
      },
      {
        name: 'stage/enc',
        nodeId: 'enc',
        kind: 'stage',
        alwaysAvailable: true,
        slate: { width: 1280, height: 720, fps: 30, sampleRate: 48000, videoCodec: 'h264' }
      }
    ])

    const [enc, twitch, youtube] = plan.workers
    expect(enc).toMatchObject({ kind: 'encode', reads: 'src/obs', writes: 'stage/enc', restart: 'always' })
    expect(twitch).toMatchObject({ kind: 'egress', reads: 'stage/enc', restart: 'always' })
    expect(twitch!.writes).toBeUndefined()
    expect(youtube!.reads).toBe('stage/enc')
  })

  it('generates the ffmpeg commands the design calls for', () => {
    const plan = compile(
      doc(
        [obs(), encode('enc', { fps: 60, videoBitrateKbps: 6000 }), rtmp('twitch')],
        ['obs>enc', 'enc>twitch']
      )
    )
    const command = (id: string) => displayArgv(plan.workers.find((w) => w.id === id)!.argv).join(' ')

    // Exercise the full audio expression against real PCM in audio-clock.itest.ts.
    expect(
      command('encode:enc').replace(/ -af \S+ -c:a /, ' -af <program audio> -c:a ')
    ).toMatchInlineSnapshot(
      `"-use_wallclock_as_timestamps 1 -rtsp_transport tcp -i rtsp://<hub>/src/obs -map 0:v:0 -map 0:a:0? -vf scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=60,format=yuv420p -c:v libx264 -preset veryfast -b:v 6000k -maxrate 6000k -bufsize 12000k -g 120 -keyint_min 120 -sc_threshold 0 -bf 2 -af <program audio> -c:a aac -b:a 160k -ar 48000 -ac 2 -f rtsp -rtsp_transport tcp rtsp://<hub>/stage/enc"`
    )
    // Egress copies, reads the hub over RTMP (never RTSP), and its key never appears in a displayed command.
    expect(command('egress:twitch')).toMatchInlineSnapshot(
      `"-rw_timeout 5000000 -i rtmp://<hub>/stage/enc -map 0:v:0 -map 0:a:0? -c copy -rw_timeout 5000000 -f flv -flvflags no_duration_filesize rtmp://live.example.com/app/***"`
    )
  })

  it('is deterministic, and independent of node and edge order', () => {
    const nodes = [obs(), encode(), rtmp('twitch'), rtmp('youtube')]
    const edges = ['obs>enc', 'enc>twitch', 'enc>youtube']
    const a = compile(doc(nodes, edges))
    const b = compile(doc([...nodes].reverse(), [...edges].reverse()))
    expect(b).toEqual(a)
  })

  it('changes a worker hash only when that worker changes', () => {
    const before = compile(
      doc([obs(), encode(), rtmp('twitch'), rtmp('youtube')], ['obs>enc', 'enc>twitch', 'enc>youtube'])
    )
    const after = compile(
      doc(
        [obs(), encode(), rtmp('twitch'), rtmp('youtube', 'other.example.com')],
        ['obs>enc', 'enc>twitch', 'enc>youtube']
      )
    )
    const hash = (plan: typeof before, id: string) => plan.workers.find((w) => w.id === id)!.specHash
    expect(hash(after, 'encode:enc')).toBe(hash(before, 'encode:enc'))
    expect(hash(after, 'egress:twitch')).toBe(hash(before, 'egress:twitch'))
    expect(hash(after, 'egress:youtube')).not.toBe(hash(before, 'egress:youtube'))
  })

  it('gives each processing chain its own stage and lets stages feed stages', () => {
    const plan = compile(
      doc(
        [file(), encode('hd'), encode('sd', { width: 854, height: 480 }), rtmp('a'), rtmp('b')],
        ['file>hd', 'hd>a', 'hd>sd', 'sd>b']
      )
    )
    expect(errors(plan)).toEqual([])
    expect(plan.workers.map((w) => [w.id, w.reads, w.writes])).toEqual([
      ['source:file', undefined, 'src/file'],
      ['encode:hd', 'src/file', 'stage/hd'],
      ['encode:sd', 'stage/hd', 'stage/sd'],
      ['egress:a', 'stage/hd', undefined],
      ['egress:b', 'stage/sd', undefined]
    ])
  })

  it('supports a pure restream with no encoder', () => {
    const plan = compile(doc([file(), rtmp('twitch')], ['file>twitch']))
    expect(plan.diagnostics).toEqual([])
    expect(plan.workers.map((w) => [w.id, w.reads])).toEqual([
      ['source:file', undefined],
      ['egress:twitch', 'src/file']
    ])
  })

  it('reports a loop as a diagnostic instead of overflowing the stack', () => {
    // The MVP crashed the main process on this graph.
    const plan = compile(
      doc([file(), encode('a'), encode('b'), rtmp('out')], ['a>b', 'b>a', 'b>out', 'file>out'])
    )
    expect(codes(plan)).toContain('error:graph.cycle')
    expect(plan.workers).toEqual([])
  })

  it('rejects a self-connection', () => {
    const plan = compile(doc([file(), encode('a'), rtmp('out')], ['file>a', 'a>a', 'a>out']))
    expect(codes(plan)).toContain('error:graph.cycle')
  })

  it('rejects a block with two incoming connections', () => {
    const plan = compile(doc([file('f1'), file('f2'), rtmp('out')], ['f1>out', 'f2>out']))
    expect(errors(plan)).toMatchObject([{ code: 'graph.multipleInputs', nodeId: 'out' }])
  })

  it('rejects connections that run the wrong way', () => {
    const plan = compile(
      doc([file(), encode(), rtmp('a'), rtmp('b')], ['file>enc', 'enc>a', 'a>b', 'enc>file'])
    )
    expect(errors(plan).map((d) => [d.code, d.nodeId])).toEqual([
      ['graph.badConnection', 'a'],
      ['graph.badConnection', 'file']
    ])
  })

  it('reports config problems on the field they belong to', () => {
    const plan = compile(
      doc(
        [
          file(),
          encode('enc', { width: 1281, fps: 29 }),
          { id: 'out', type: 'output.rtmp', config: { url: 'http://example.com' } }
        ],
        ['file>enc', 'enc>out']
      )
    )
    expect(errors(plan).map((d) => [d.nodeId, d.field])).toEqual([
      ['enc', 'width'],
      ['enc', 'fps'],
      ['out', 'url']
    ])
    expect(plan.workers).toEqual([])
  })

  it('lets the rest of the pipeline run while an unconnected block is still half-configured', () => {
    const plan = compile(
      doc(
        [file(), rtmp('live'), { id: 'draft', type: 'output.rtmp', config: {} }, encode('spare')],
        ['file>live', 'file>spare']
      )
    )
    expect(errors(plan)).toEqual([])
    expect(codes(plan).sort()).toEqual([
      'warning:config.invalid',
      'warning:graph.unused',
      'warning:graph.unused'
    ])
    expect(plan.workers.map((w) => w.id)).toEqual(['source:file', 'egress:live'])
  })

  it('does not run an encoder that leads nowhere', () => {
    const plan = compile(
      doc([file(), encode('used'), encode('unused'), rtmp('out')], ['file>used', 'file>unused', 'used>out'])
    )
    expect(plan.workers.map((w) => w.id)).toEqual(['source:file', 'encode:used', 'egress:out'])
    expect(plan.diagnostics).toMatchObject([{ severity: 'warning', code: 'graph.unused', nodeId: 'unused' }])
  })

  it('says so when there is nothing to run', () => {
    expect(codes(compile(doc([], [])))).toEqual(['error:graph.empty'])
    expect(codes(compile(doc([file()], [])))).toContain('error:graph.empty')
  })

  it('reports unknown block types and duplicate ids', () => {
    const plan = compile(doc([file(), { id: 'x', type: 'filter.sparkles' }, file()], []))
    expect(errors(plan).map((d) => d.code)).toEqual(['block.unknown', 'graph.duplicateId'])
  })

  it('requires ingest blocks of one protocol to share a listener', () => {
    const ok = compile(doc([obs('a'), obs('b'), rtmp('x'), rtmp('y')], ['a>x', 'b>y']))
    expect(errors(ok)).toEqual([])
    const clash = compile(doc([obs('a'), obs('b', { port: 1936 }), rtmp('x'), rtmp('y')], ['a>x', 'b>y']))
    expect(errors(clash)).toMatchObject([{ code: 'ingest.conflict', nodeId: 'b' }])
  })

  describe('source-loss fallback', () => {
    it('keeps a live source path available only when an encoder is there to absorb the fallback format', () => {
      const withEncoder = compile(doc([obs(), encode(), rtmp('out')], ['obs>enc', 'enc>out']))
      expect(withEncoder.hubPaths.find((p) => p.name === 'src/obs')?.alwaysAvailable).toBe(true)

      const direct = compile(doc([obs(), rtmp('out')], ['obs>out']))
      expect(direct.hubPaths.find((p) => p.name === 'src/obs')?.alwaysAvailable).toBe(false)
      expect(direct.diagnostics).toMatchObject([
        { severity: 'warning', code: 'restream.noFallback', nodeId: 'out' }
      ])
    })

    it('warns about a direct output even when the same source also feeds an encoder', () => {
      const plan = compile(
        doc([obs(), encode(), rtmp('clean'), rtmp('raw')], ['obs>enc', 'enc>clean', 'obs>raw'])
      )
      expect(plan.hubPaths.find((p) => p.name === 'src/obs')?.alwaysAvailable).toBe(true)
      expect(plan.diagnostics).toMatchObject([{ code: 'restream.noFallback', nodeId: 'raw' }])
    })

    it('can be turned off for sources, while stages stay available across encoder restarts', () => {
      const plan = compile(
        doc([obs(), encode(), rtmp('out')], ['obs>enc', 'enc>out'], { keepAliveOnSourceLoss: false })
      )
      expect(plan.hubPaths.map((p) => [p.name, p.alwaysAvailable])).toEqual([
        ['src/obs', false],
        ['stage/enc', true]
      ])
      expect(plan.diagnostics).toEqual([])
    })

    it('renders the stage slate at the stage format', () => {
      const plan = compile(
        doc(
          [file(), encode('enc', { width: 1920, height: 1080, fps: 60 }), rtmp('out')],
          ['file>enc', 'enc>out']
        )
      )
      expect(plan.hubPaths.find((p) => p.kind === 'stage')?.slate).toEqual({
        width: 1920,
        height: 1080,
        fps: 60,
        sampleRate: 48000,
        videoCodec: 'h264'
      })
    })
  })

  describe('block commands', () => {
    const commandFor = (node: NodeInput, upstream: NodeInput = encode()) => {
      const plan = compile(
        doc([file(), upstream, node], [`file>${upstream.id}`, `${upstream.id}>${node.id}`])
      )
      expect(errors(plan)).toEqual([])
      return displayArgv(plan.workers.find((w) => w.nodeIds[0] === node.id)!.argv)
    }

    it('file input loops at native rate and restarts; a one-shot file does not restart', () => {
      const looping = compile(doc([file(), rtmp('out')], ['file>out'])).workers[0]!
      expect(displayArgv(looping.argv).join(' ')).toBe(
        '-stream_loop -1 -re -i /media/show.mp4 -map 0:v:0 -map 0:a:0? -c copy -f rtsp -rtsp_transport tcp rtsp://<hub>/src/file'
      )
      expect(looping.restart).toBe('always')

      const once = compile(
        doc(
          [
            { id: 'file', type: 'input.file', config: { path: 'C:\\media\\show.mp4', loop: false } },
            rtmp('out')
          ],
          ['file>out']
        )
      ).workers[0]!
      expect(displayArgv(once.argv)).not.toContain('-stream_loop')
      expect(once.restart).toBe('never')
    })

    it('SRT pull keeps its passphrase out of the displayed command', () => {
      const plan = compile(
        doc(
          [
            {
              id: 'pull',
              type: 'input.srtCaller',
              config: {
                host: 'venue.example.com',
                port: 9000,
                streamId: 'cam/1',
                passphrase: { $secret: 'venue' }
              }
            },
            rtmp('out')
          ],
          ['pull>out']
        )
      )
      expect(displayArgv(plan.workers[0]!.argv)[1]).toBe(
        'srt://venue.example.com:9000?mode=caller&latency=200000&streamid=cam%2F1&passphrase=***'
      )
    })

    it('SRT output reads the hub over SRT, which carries DTS', () => {
      const argv = commandFor({
        id: 'out',
        type: 'output.srt',
        config: { host: '203.0.113.9', port: 9000, latencyMs: 120 }
      })
      expect(argv.join(' ')).toBe(
        '-analyzeduration 1000000 -i srt://<hub>/stage/enc -map 0:v:0 -map 0:a:0? -c copy -f mpegts srt://203.0.113.9:9000?mode=caller&latency=120000&pkt_size=1316'
      )
    })

    it('HLS and recording outputs write under the chosen folder with forward slashes', () => {
      const hls = commandFor({ id: 'out', type: 'output.hls', config: { dir: 'D:\\streams\\live\\' } })
      expect(hls.slice(-2)).toEqual(['D:/streams/live/segment_%d.ts', 'D:/streams/live/playlist.m3u8'])
      const rec = commandFor({
        id: 'out',
        type: 'output.record',
        config: { dir: '/var/rec', segmentMinutes: 30 }
      })
      expect(rec.slice(-7)).toEqual([
        '-segment_time',
        '1800',
        '-reset_timestamps',
        '1',
        '-strftime',
        '1',
        '/var/rec/rec-%Y%m%d-%H%M%S.mkv'
      ])
    })
  })
})
