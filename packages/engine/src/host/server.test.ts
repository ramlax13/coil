import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PreviewDecoder } from '@coil/schema'
import type { HostEvent, PreviewMessage } from '@coil/schema'
import { Engine } from '../engine'
import { startHostServer } from './server'
import type { HostServer } from './server'
import { callHost, HostService, MemorySecretStore } from './service'

/**
 * The host server can start processes and holds stream keys, so these tests
 * are mostly about who is refused. Nothing here starts a pipeline: no ffmpeg
 * or MediaMTX is needed.
 */
describe('host server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coil-host-'))
  const staticDir = join(dir, 'ui')
  let engine: Engine
  let host: HostService
  let secrets: MemorySecretStore
  let server: HostServer

  /** Raw request, so tests can set headers (Host, Origin) that fetch does not allow. */
  const send = (opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: server.port,
          method: opts.method ?? 'GET',
          path: opts.path,
          headers: { Host: `127.0.0.1:${server.port}`, ...opts.headers }
        },
        (res) => {
          let body = ''
          res.on('data', (chunk: Buffer) => (body += chunk.toString()))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
        }
      )
      req.on('error', reject)
      req.end(opts.body)
    })

  const rpc = (method: string, params: unknown = {}, headers: Record<string, string> = {}) =>
    send({
      method: 'POST',
      path: '/rpc',
      headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ method, params })
    })

  beforeAll(async () => {
    mkdirSync(staticDir)
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>ui</title>')
    writeFileSync(join(dir, 'secret.txt'), 'outside the served folder')
    engine = new Engine({ stateDir: join(dir, 'state'), logFiles: false, binaries: {} })
    secrets = new MemorySecretStore()
    host = new HostService({ engine, secrets, appDir: join(dir, 'app') })
    server = await startHostServer({ host, staticDir, allowedOrigins: ['http://localhost:5173'] })
  })
  afterAll(async () => {
    await server.close()
    host.dispose()
    await engine.shutdown()
    rmSync(dir, { recursive: true, force: true })
  })

  describe('who may call the API', () => {
    it('accepts a request with the token', async () => {
      const res = await rpc('state.get')
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toMatchObject({
        ok: true,
        result: { snapshot: { status: 'idle' }, secretIds: [] }
      })
    })

    it('refuses a request with no token or the wrong one', async () => {
      const none = await send({ method: 'POST', path: '/rpc', body: '{"method":"state.get"}' })
      expect(none.status).toBe(401)
      const wrong = await rpc('state.get', {}, { Authorization: 'Bearer not-the-token' })
      expect(wrong.status).toBe(401)
      const events = await send({ path: '/events' })
      expect(events.status).toBe(401)
    })

    it('refuses a request addressed to another host name (DNS rebinding)', async () => {
      // A hostile page whose domain resolves to 127.0.0.1 reaches us with its own name in Host.
      const res = await rpc('state.get', {}, { Host: `evil.example:${server.port}` })
      expect(res.status).toBe(403)
      const page = await send({ path: '/', headers: { Host: 'evil.example' } })
      expect(page.status).toBe(403)
    })

    it('refuses a request made by a page from another origin, even with the token', async () => {
      const res = await rpc('state.get', {}, { Origin: 'https://evil.example' })
      expect(res.status).toBe(403)
    })

    it('accepts its own origin and an explicitly allowed dev origin', async () => {
      expect((await rpc('state.get', {}, { Origin: `http://127.0.0.1:${server.port}` })).status).toBe(200)
      expect((await rpc('state.get', {}, { Origin: 'http://localhost:5173' })).status).toBe(200)
    })

    it('listens on loopback only', () => {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=/)
    })
  })

  describe('live preview', () => {
    /** Read a preview until the first message arrives, then hang up, as a closed tab would. */
    const firstMessage = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; message?: PreviewMessage }>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: server.port,
            path,
            headers: { Host: `127.0.0.1:${server.port}`, Authorization: `Bearer ${server.token}`, ...headers }
          },
          (res) => {
            if (res.statusCode !== 200) {
              res.resume()
              return resolve({ status: res.statusCode ?? 0 })
            }
            const decoder = new PreviewDecoder((message) => {
              resolve({ status: 200, message })
              req.destroy()
            })
            res.on('data', (chunk: Buffer) => decoder.push(chunk))
            res.on('error', () => {})
          }
        )
        req.on('error', reject)
        req.end()
      })

    it('is guarded like every other API call', async () => {
      expect((await send({ path: '/preview?node=cam' })).status).toBe(401)
      expect((await firstMessage('/preview?node=cam', { Authorization: 'Bearer nope' })).status).toBe(401)
      expect((await firstMessage('/preview?node=cam', { Origin: 'https://evil.example' })).status).toBe(403)
      expect((await firstMessage('/preview?node=cam', { Host: 'evil.example' })).status).toBe(403)
    })

    it('takes a block id and nothing else', async () => {
      expect((await firstMessage('/preview')).status).toBe(400)
      expect((await firstMessage('/preview?node=../../etc/passwd')).status).toBe(400)
      expect((await firstMessage('/preview?node=rtsp%3A%2F%2Fevil.example%2Fx')).status).toBe(400)
    })

    it('answers at once with why there is nothing to show while nothing is running', async () => {
      const reply = await firstMessage('/preview?node=cam')
      expect(reply).toEqual({
        status: 200,
        message: { type: 'status', status: { state: 'idle', detail: 'Start the pipeline to see this block' } }
      })
    })
  })

  describe('what the API accepts', () => {
    it('rejects unknown methods and malformed bodies without acting on them', async () => {
      expect((await rpc('engine.runCommand', { argv: ['ffmpeg'] })).status).toBe(404)
      expect((await rpc('constructor')).status).toBe(404)
      const garbage = await send({
        method: 'POST',
        path: '/rpc',
        headers: { Authorization: `Bearer ${server.token}` },
        body: '{not json'
      })
      expect(garbage.status).toBe(400)
    })

    it('validates parameters before use', async () => {
      const badId = await rpc('secrets.set', { id: '../../etc/passwd', value: 'x' })
      expect(badId.status).toBe(400)
      const noValue = await rpc('secrets.set', { id: 'twitch' })
      expect(noValue.status).toBe(400)
      expect(secrets.ids()).toEqual([])
    })

    it('refuses an oversized body', async () => {
      const res = await rpc('doc.save', { doc: { blob: 'x'.repeat(1024 * 1024 + 10) } }).catch(() => ({
        status: 0
      }))
      expect([0, 400]).toContain(res.status)
    })
  })

  describe('secrets', () => {
    it('can be set and deleted, and are only ever reported by id', async () => {
      const events: HostEvent[] = []
      const off = host.on((e) => events.push(e))
      await rpc('secrets.set', { id: 'twitch', value: 'live_abc123_secret' })
      const state = await rpc('state.get')
      expect(JSON.parse(state.body)).toMatchObject({
        result: { secretIds: ['twitch'], secretsPersist: false }
      })
      expect(state.body).not.toContain('live_abc123_secret')
      expect(JSON.stringify(events)).not.toContain('live_abc123_secret')
      expect(events).toContainEqual({ type: 'secrets', secretIds: ['twitch'] })

      await rpc('secrets.delete', { id: 'twitch' })
      expect(secrets.ids()).toEqual([])
      off()
    })

    it('are used for planning without being echoed back', async () => {
      secrets.set('out_key', 'live_abc123_secret')
      const doc = {
        schemaVersion: 1,
        id: 'p',
        nodes: [
          { id: 'file', type: 'input.file', config: { path: '/media/a.mp4' } },
          {
            id: 'out',
            type: 'output.rtmp',
            config: { url: 'rtmp://live.example.com/app', streamKey: { $secret: 'out_key' } }
          }
        ],
        edges: [{ id: 'e', source: 'file', target: 'out' }]
      }
      const res = await rpc('engine.plan', { doc })
      const reply = JSON.parse(res.body) as {
        result: { commands: { command: string[] }[]; diff: { start: unknown[] } }
      }
      expect(reply.result.diff.start).toHaveLength(2)
      expect(reply.result.commands[1]?.command.at(-1)).toBe('rtmp://live.example.com/app/***')
      expect(res.body).not.toContain('live_abc123_secret')
      secrets.delete('out_key')
    })

    it('gives no ingest address for a block that is not running', async () => {
      expect(await callHost(host, 'ingest.address', { nodeId: 'obs' })).toBeNull()
    })
  })

  it('binds a reviewed plan to the engine state and passes its guard through the host', async () => {
    const doc = { schemaVersion: 1, id: 'review', nodes: [], edges: [] }
    const { snapshot } = await callHost(host, 'state.get', {})
    const { planId } = await callHost(host, 'engine.plan', { doc })
    expect(planId).toBeTruthy()
    expect(planId).toBe(snapshot.planId)
    const stale = { expectedPlanId: 'old' }
    const refused = { ok: false, diagnostics: [{ code: 'engine.stalePlan' }] }
    expect(await callHost(host, 'engine.apply', { doc, ...stale })).toMatchObject(refused)
    expect(await callHost(host, 'engine.setRunning', { allOutputs: true, ...stale })).toMatchObject(refused)
    await expect(callHost(host, 'engine.stop', stale)).rejects.toThrow(/changed/)
    expect((await callHost(host, 'state.get', {})).snapshot.planId).toBe(planId)
  })

  describe('the autosaved pipeline', () => {
    it('round-trips through doc.save and state.get', async () => {
      const doc = { schemaVersion: 1, id: 'saved', name: 'My show', nodes: [], edges: [] }
      expect((await rpc('doc.save', { doc })).status).toBe(200)
      expect(JSON.parse((await rpc('state.get')).body)).toMatchObject({ result: { doc } })
    })
  })

  describe('static files', () => {
    it('serves the UI with a strict content security policy', async () => {
      const res = await send({ path: '/' })
      expect(res.status).toBe(200)
      expect(res.body).toContain('<title>ui</title>')
      const csp = String(res.headers['content-security-policy'])
      expect(csp).toContain("default-src 'none'")
      expect(csp).toContain("script-src 'self'")
      expect(csp).not.toMatch(/https?:/) // no remote origin is allowed for anything
      expect(res.headers['x-content-type-options']).toBe('nosniff')
    })

    it('does not serve files outside its folder', async () => {
      // The MVP's preview server answered GET /../file with files from anywhere on disk.
      for (const path of [
        '/../secret.txt',
        '/..%2Fsecret.txt',
        '/%2e%2e/secret.txt',
        '/..\\secret.txt',
        '/ui/../../secret.txt'
      ]) {
        const res = await send({ path })
        expect(res.status, path).toBe(404)
        expect(res.body, path).not.toContain('outside the served folder')
      }
    })

    it('does not accept writes', async () => {
      expect((await send({ method: 'POST', path: '/index.html', body: 'x' })).status).toBe(405)
    })
  })
})
