import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import type { EngineSnapshot } from '@coil/schema'
import { freeTcpPort } from '../src/hub/ports'
import { sleep, tempDir, waitFor } from './harness'

/**
 * `coil serve --resume` as a server runs it: a real process, killed without warning in the middle
 * of a stream, then started again on the same state folder.
 */
describe('a server that is restarted', () => {
  const tmp = tempDir('serve')
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts')
  const stateDir = join(tmp.dir, 'state')
  const keyFile = join(tmp.dir, 'coil.key')
  const TOKEN = 'integration-test-token'
  let proc: ChildProcess | undefined
  let port = 0
  let log = ''

  const start = async () => {
    port = await freeTcpPort()
    log = ''
    proc = spawn(
      process.execPath,
      [
        ...['--import', 'tsx', cli, 'serve', '--resume'],
        ...['--port', String(port), '--state-dir', stateDir, '--vault-key', keyFile]
      ],
      {
        cwd: dirname(cli), // where `tsx` resolves
        env: { ...process.env, COIL_TOKEN: TOKEN },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
    for (const stream of [proc.stdout, proc.stderr])
      stream!.on('data', (chunk: Buffer) => (log += chunk.toString()))
    await waitFor('the server to listen', () => log.includes('Coil editor:')).catch((err: unknown) => {
      throw new Error(`${String(err)}\n${log}`)
    })
  }
  /** As a crash or a power cut would: no handler runs. */
  const crash = async () => {
    const gone = new Promise((resolve) => proc!.once('exit', resolve))
    proc!.kill('SIGKILL')
    await gone
  }
  const rpc = async <T>(method: string, params: unknown = {}): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params })
    })
    const reply = (await res.json()) as { ok: boolean; result: T; error?: string }
    if (!reply.ok) throw new Error(reply.error)
    return reply.result
  }
  const snapshot = async () => (await rpc<{ snapshot: EngineSnapshot }>('state.get')).snapshot
  const states = async (): Promise<Partial<Record<string, string>>> =>
    Object.fromEntries((await snapshot()).workers.map((w) => [w.nodeIds.at(-1) ?? w.id, w.state]))
  const segments = (dir: string) =>
    existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.ts')).length : 0

  const onAir = join(tmp.dir, 'on-air')
  const stopped = join(tmp.dir, 'stopped')
  const doc = {
    schemaVersion: 1,
    id: 'resume',
    name: 'Resume',
    nodes: [
      {
        id: 'bars',
        type: 'input.testPattern',
        position: { x: 0, y: 0 },
        config: { width: 320, height: 180 }
      },
      { id: 'enc', type: 'process.encode', position: { x: 1, y: 0 }, config: { width: 320, height: 180 } },
      { id: 'a', type: 'output.hls', position: { x: 2, y: 0 }, config: { dir: onAir } },
      { id: 'b', type: 'output.hls', position: { x: 2, y: 1 }, config: { dir: stopped } }
    ],
    edges: [
      { id: 'e1', source: 'bars', target: 'enc' },
      { id: 'e2', source: 'enc', target: 'a' },
      { id: 'e3', source: 'enc', target: 'b' }
    ]
  }

  afterAll(async () => {
    if (proc?.exitCode === null && proc.signalCode === null) {
      // Leaves nothing behind even where SIGTERM is not a graceful stop (Windows).
      await rpc('engine.stop').catch(() => {})
      proc.kill()
    }
    await sleep(500)
    tmp.cleanup()
  })

  it('brings back what was on air, keeps off what was stopped, and still has its keys', async () => {
    for (const dir of [onAir, stopped]) mkdirSync(dir)
    writeFileSync(keyFile, 'integration-test-vault-key-0123456789')
    await start()
    await rpc('secrets.set', { id: 'platform_key', value: 'live_secret_value' })
    const applied = await rpc<{ ok: boolean }>('engine.apply', { doc })
    expect(applied).toMatchObject({ ok: true })
    await waitFor('both outputs to write', () => segments(onAir) > 0 && segments(stopped) > 0, 60_000)
    expect(await rpc('engine.setRunning', { off: ['b'] })).toMatchObject({ ok: true })
    // An edit that was saved but never applied must not go on air by itself.
    await rpc('doc.save', { doc: { ...doc, nodes: [], edges: [] } })
    await crash()

    const before = readFileSync(join(onAir, 'playlist.m3u8'), 'utf8')
    await start()
    await waitFor('the pipeline to come back', async () => (await states()).a === 'running', 60_000)
    await waitFor(
      'new segments',
      () =>
        existsSync(join(onAir, 'playlist.m3u8')) &&
        readFileSync(join(onAir, 'playlist.m3u8'), 'utf8') !== before
    )
    expect(await states()).not.toHaveProperty('b')
    const state = await rpc<{ secretIds: string[]; secretsPersist: boolean }>('state.get')
    expect(state).toMatchObject({ secretIds: ['platform_key'], secretsPersist: true })
    expect(readFileSync(join(stateDir, 'app', 'keys.json'), 'utf8')).not.toContain('live_secret_value')
  })

  it('stays stopped after the operator pressed Stop', async () => {
    await rpc('engine.stop')
    await crash()
    await start()
    await sleep(2000)
    expect((await snapshot()).status).toBe('idle')
    expect(log).not.toContain('Brought back')
  })

  it('comes back in preview with every output still held', async () => {
    expect(await rpc('engine.apply', { doc, outputs: 'hold' })).toMatchObject({ ok: true })
    await crash()
    await start()
    await waitFor('the encoder to come back', async () => (await states()).enc === 'running', 60_000)
    expect(await snapshot()).toMatchObject({ outputsHeld: true })
    expect(Object.keys(await states())).not.toEqual(expect.arrayContaining(['a']))
  })

  it('starts nothing when the record of the run is damaged', async () => {
    await crash()
    writeFileSync(join(stateDir, 'app', 'running.json'), '{ "version": 1, "doc"')
    await start()
    await waitFor('the refusal', () => log.includes('damaged'))
    expect((await snapshot()).status).toBe('idle')
  })
})
