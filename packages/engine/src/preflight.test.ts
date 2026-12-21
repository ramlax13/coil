import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { compile } from './compiler/compile'
import { doc } from './compiler/testing'
import { parseEncoders, parseFfmpegVersion, parseFilters, parseProtocols, preflight } from './preflight'

describe('ffmpeg output parsers', () => {
  it('reads the major version from release, distro and git builds', () => {
    expect(parseFfmpegVersion('ffmpeg version 8.0-full_build-www.gyan.dev Copyright (c) 2000-2025')).toEqual({
      version: '8.0-full_build-www.gyan.dev',
      major: 8
    })
    expect(parseFfmpegVersion('ffmpeg version n7.1 Copyright')?.major).toBe(7)
    expect(parseFfmpegVersion('ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright')?.major).toBe(4)
    // A git build has no release number; assume it is recent rather than block it.
    expect(parseFfmpegVersion('ffmpeg version N-112345-gabcdef Copyright')?.major).toBe(
      Number.POSITIVE_INFINITY
    )
    expect(parseFfmpegVersion('not ffmpeg')).toBeUndefined()
  })

  it('lists encoders', () => {
    const out = [
      'Encoders:',
      ' V..... = Video',
      ' ------',
      ' V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC (codec h264)',
      ' A....D aac                  AAC (Advanced Audio Coding)',
      ' V.S..D mpeg4                MPEG-4 part 2'
    ].join('\n')
    expect([...parseEncoders(out)]).toEqual(['libx264', 'aac', 'mpeg4'])
  })

  it('lists protocols from both directions', () => {
    const out = 'Supported file protocols:\nInput:\n  file\n  rtmp\n  srt\nOutput:\n  file\n  rtmps\n'
    expect([...parseProtocols(out)].sort()).toEqual(['file', 'rtmp', 'rtmps', 'srt'])
  })
})

describe('ffmpeg filter list', () => {
  it('reads filter names from both the two- and three-flag layouts', () => {
    const out = [
      'Filters:',
      '  T.. = Timeline support',
      '  A = Audio input/output',
      ' T. drawtext          V->V       Draw text on top of video frames.',
      ' .. loudnorm          A->A       EBU R128 loudness normalization',
      ' TSC overlay          VV->V      Overlay a video source on top of the input.',
      ' .S. zscale           V->V       Apply resizing, colorspace and bit depth conversion.',
      ' ... anullsrc         |->A       Null audio source.'
    ].join('\n')
    expect([...parseFilters(out)]).toEqual(['drawtext', 'loudnorm', 'overlay', 'zscale', 'anullsrc'])
  })
})

describe('preflight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coil-preflight-'))
  const video = join(dir, 'clip.mp4')
  writeFileSync(video, 'not really a video')
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  // No ffmpeg/mediamtx paths given, so those two diagnostics are always present; the tests look past them.
  const check = async (
    nodes: Parameters<typeof doc>[0],
    edges: string[],
    secrets: Record<string, string> = {}
  ) => {
    const d = doc(nodes, edges)
    const found = await preflight(d, compile(d), { binaries: {}, secrets })
    return found.map((x) => [x.code, x.nodeId, x.field].filter(Boolean).join(' '))
  }

  it('checks SRT passphrase length in bytes without printing the value', async () => {
    const nodes = [
      {
        id: 'a',
        type: 'input.srtCaller',
        config: { host: '127.0.0.1', port: 1777, passphrase: { $secret: 'pull' } }
      },
      {
        id: 'b',
        type: 'output.srt',
        config: { host: '127.0.0.1', port: 1778, passphrase: { $secret: 'send' } }
      }
    ]
    expect(await check(nodes, ['a>b'], { pull: 'x'.repeat(9), send: 'é'.repeat(41) })).toEqual(
      expect.arrayContaining(['preflight.srtPassphrase a passphrase', 'preflight.srtPassphrase b passphrase'])
    )
    expect(await check(nodes, ['a>b'], { pull: 'é'.repeat(5), send: 'x'.repeat(80) })).toEqual([
      'preflight.hubMissing',
      'preflight.ffmpegMissing'
    ])
  })

  it('finds a live UDP binding, and permits its own binding when applying an edit', async () => {
    const socket = createSocket('udp4')
    socket.bind(0, '127.0.0.1')
    await once(socket, 'listening')
    try {
      const port = socket.address().port
      const d = doc(
        [
          { id: 'feed', type: 'input.udp', config: { port, exposure: 'local' } },
          { id: 'send', type: 'output.hls', config: { dir } }
        ],
        ['feed>send']
      )
      const ctx = { binaries: {}, secrets: {} }
      const plan = compile(d)
      expect(await preflight(d, plan, ctx)).toContainEqual(
        expect.objectContaining({ nodeId: 'feed', code: 'preflight.portInUse' })
      )
      expect(
        await preflight(d, plan, { ...ctx, heldUdp: new Set([`127.0.0.1:${port}`]) })
      ).not.toContainEqual(expect.objectContaining({ code: 'preflight.portInUse' }))
    } finally {
      socket.close()
    }
  })

  it('finds two planned listeners on a single datagram port', async () => {
    const found = await check(
      [
        { id: 'feed', type: 'input.udp', config: { port: 24551 } },
        { id: 'send', type: 'output.srtListen', config: { port: 24551, streamKey: { $secret: 'access' } } }
      ],
      ['feed>send'],
      { access: 'reserved:separator' }
    )
    expect(found).toContain('preflight.udpConflict feed port')
    expect(found).toContain('preflight.srtKey send streamKey')
  })

  it('reports missing binaries with how to fix them', async () => {
    const found = await check(
      [
        { id: 'f', type: 'input.file', config: { path: video } },
        { id: 'o', type: 'output.hls', config: { dir } }
      ],
      ['f>o']
    )
    expect(found).toEqual(['preflight.hubMissing', 'preflight.ffmpegMissing'])
  })

  it('checks the files that picture blocks read, wherever their schema says a field is a file', async () => {
    const found = await check(
      [
        { id: 'f', type: 'input.file', config: { path: video } },
        { id: 'logo', type: 'filter.image', config: { path: join(dir, 'missing.png') } },
        { id: 'look', type: 'filter.lut', config: { path: join(dir, 'missing.cube') } },
        { id: 'title', type: 'filter.text', config: { text: 'Hi', fontFile: video } },
        { id: 'e', type: 'process.encode', config: {} },
        { id: 'o', type: 'output.hls', config: { dir } }
      ],
      ['f>logo', 'logo>look', 'look>title', 'title>e', 'e>o']
    )
    expect(found).toContain('preflight.fileMissing logo path')
    expect(found).toContain('preflight.fileMissing look path')
    expect(found.filter((x) => x.includes('title'))).toEqual([]) // its font file exists
  })

  it('reports an input file that does not exist and an output folder that does not exist', async () => {
    const found = await check(
      [
        { id: 'f', type: 'input.file', config: { path: join(dir, 'missing.mp4') } },
        { id: 'o', type: 'output.record', config: { dir: join(dir, 'nowhere') } }
      ],
      ['f>o']
    )
    expect(found).toContain('preflight.fileMissing f path')
    expect(found).toContain('preflight.dirUnusable o dir')
  })

  it('reports a secret with no value against the block that needs it', async () => {
    const nodes = [
      { id: 'f', type: 'input.file', config: { path: video } },
      {
        id: 'o',
        type: 'output.rtmp',
        config: { url: 'rtmp://live.example.com/app', streamKey: { $secret: 'twitch' } }
      }
    ]
    expect(await check(nodes, ['f>o'])).toContain('preflight.secretMissing o')
    expect(await check(nodes, ['f>o'], { twitch: '' })).toContain('preflight.secretMissing o')
    expect(await check(nodes, ['f>o'], { twitch: 'live_abc' })).not.toContain('preflight.secretMissing o')
  })

  it('does not check blocks that will not run', async () => {
    const found = await check(
      [
        { id: 'f', type: 'input.file', config: { path: video } },
        { id: 'o', type: 'output.hls', config: { dir } },
        { id: 'spare', type: 'input.file', config: { path: join(dir, 'missing.mp4') } }
      ],
      ['f>o']
    )
    expect(found.some((x) => x.startsWith('preflight.fileMissing'))).toBe(false)
  })
})
