import { describe, expect, it } from 'vitest'
import { compile } from '../compiler/compile'
import { doc } from '../compiler/testing'
import { buildHubSetup, ingestAddress, listenerKeyOf } from './config'
import type { HubRuntime } from './config'

const runtime: HubRuntime = {
  ports: { rtsp: 5001, rtmp: 5002, srt: 5003, api: 5004 },
  user: 'engine',
  pass: 'c0ffee1234'
}
const secrets = { obs_key: 'ingest-secret' }

const pipeline = (ingest: Record<string, unknown> = {}) =>
  compile(
    doc(
      [
        { id: 'obs', type: 'input.rtmpListen', config: { streamKey: { $secret: 'obs_key' }, ...ingest } },
        { id: 'enc', type: 'process.encode' },
        { id: 'out', type: 'output.rtmp', config: { url: 'rtmp://live.example.com/app' } }
      ],
      ['obs>enc', 'enc>out']
    )
  )

const setupFor = (ingest?: Record<string, unknown>) =>
  buildHubSetup({
    paths: pipeline(ingest).hubPaths,
    runtime,
    secrets,
    slateFiles: { 'stage/enc': '/state/slates/s.mp4' }
  })

type User = { user: string; pass: string; ips: string[]; permissions: { action: string; path?: string }[] }

describe('buildHubSetup', () => {
  it('keeps every listener on loopback by default', () => {
    const { global } = setupFor()
    expect(global.rtspAddress).toBe('127.0.0.1:5001')
    expect(global.apiAddress).toBe('127.0.0.1:5004')
    expect(global.rtmpAddress).toBe('127.0.0.1:1935')
    expect(global.srtAddress).toBe('127.0.0.1:5003')
    expect(global.rtspTransports).toEqual(['tcp'])
  })

  it('opens only the ingest protocol to the network when asked, never RTSP or the API', () => {
    const { global } = setupFor({ exposure: 'lan', port: 1936 })
    expect(global.rtmpAddress).toBe('0.0.0.0:1936')
    expect(global.rtspAddress).toBe('127.0.0.1:5001')
    expect(global.apiAddress).toBe('127.0.0.1:5004')
    expect(global.srtAddress).toBe('127.0.0.1:5003')
  })

  it('has no anonymous user, and confines each credential to what it needs', () => {
    const users = setupFor({ exposure: 'lan' }).global.authInternalUsers as User[]
    expect(users.map((u) => u.user)).toEqual(['obs', 'engine'])
    expect(users.every((u) => u.user !== 'any' && u.pass.length > 0)).toBe(true)

    const [ingest, internal] = users
    // The ingest key can publish to its own path from anywhere, and can do nothing else.
    expect(ingest).toEqual({
      user: 'obs',
      pass: expect.stringMatching(/^sha256:/) as unknown,
      ips: [],
      permissions: [{ action: 'publish', path: 'src/obs' }]
    })
    // The internal credential is powerful, so it only works from this machine.
    expect(internal!.ips).toEqual(['127.0.0.1', '::1'])
    expect(internal!.pass).toMatch(/^sha256:/)
    expect(JSON.stringify(users)).not.toContain(runtime.pass)
    expect(JSON.stringify(users)).not.toContain(secrets.obs_key)
    expect(internal!.permissions.map((p) => p.action)).toEqual(['publish', 'read', 'api'])
  })

  it('declares exactly the paths in the plan, with no catch-all', () => {
    const { paths } = setupFor()
    expect(Object.keys(paths)).toEqual(['src/obs', 'stage/enc'])
    expect(paths['stage/enc']).toEqual({ alwaysAvailable: true, alwaysAvailableFile: '/state/slates/s.mp4' })
    expect(paths['src/obs']).toMatchObject({
      alwaysAvailable: true,
      alwaysAvailableTracks: [{ codec: 'H264' }, { codec: 'MPEG4Audio' }]
    })
  })

  it('points internal workers at the port the hub really listens on', () => {
    // With an ingest block the RTMP listener moves to the ingest port; internal readers must follow.
    expect(setupFor({ port: 1936 }).endpoints.ports).toEqual({ rtsp: 5001, rtmp: 1936, srt: 5003 })
  })

  it('fails loudly rather than configure an ingest without its key', () => {
    expect(() => buildHubSetup({ paths: pipeline().hubPaths, runtime, secrets: {}, slateFiles: {} })).toThrow(
      /obs_key/
    )
  })

  it('rejects reserved listener ids and inherited or empty key values', () => {
    for (const id of ['any', 'engine']) {
      const plan = compile(
        doc(
          [
            { id, type: 'input.rtmpListen', config: { streamKey: { $secret: 'x' } } },
            { id: 'dest', type: 'output.udp', config: { host: '127.0.0.1' } }
          ],
          [id + '>dest']
        )
      )
      expect(plan.diagnostics).toContainEqual(
        expect.objectContaining({ code: 'ingest.reservedUser', nodeId: id })
      )
    }
    for (const id of ['constructor', 'obs_key']) {
      const paths = pipeline({ streamKey: { $secret: id } }).hubPaths
      expect(() => buildHubSetup({ paths, runtime, secrets: { obs_key: '' }, slateFiles: {} })).toThrow(
        /not provided/
      )
    }
  })

  it('reports where encoders should connect, without the key', () => {
    const setup = setupFor({ exposure: 'lan' })
    expect(setup.ingests).toEqual([
      { nodeId: 'obs', protocol: 'rtmp', exposure: 'lan', port: 1935, path: 'src/obs', user: 'obs' }
    ])
    expect(JSON.stringify(setup.ingests)).not.toContain('ingest-secret')
    expect(ingestAddress(setup.ingests[0]!, '192.168.1.20', 'ingest-secret')).toEqual({
      server: 'rtmp://192.168.1.20:1935/src',
      streamKey: 'obs?user=obs&pass=ingest-secret'
    })
  })

  it('changes its listener identity only when a listener address changes', () => {
    expect(listenerKeyOf(setupFor())).toBe(listenerKeyOf(setupFor()))
    expect(listenerKeyOf(setupFor({ exposure: 'lan' }))).not.toBe(listenerKeyOf(setupFor()))
  })
})
