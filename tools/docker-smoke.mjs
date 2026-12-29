#!/usr/bin/env node
// Runs the container the way docs/docker.md says to, on Linux: starts it through compose.yaml, puts
// a pipeline on air, kills Coil without warning, and checks what comes back. Needs coil.key and
// media/hls in the project folder, and removes the container and its volume when done.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const token = randomBytes(24).toString('base64url')
const streamKey = 'smoke-' + randomBytes(12).toString('hex')
const hls = join(root, 'media', 'hls')
for (const path of [join(root, 'coil.key'), hls])
  if (!existsSync(path)) throw new Error(`${path} is missing: follow docs/docker.md first`)

const compose = (...args) => {
  const r = spawnSync('docker', ['compose', '-p', 'coil-smoke', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, COIL_TOKEN: token }
  })
  if (r.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed\n${r.stdout}\n${r.stderr}`)
  return r.stdout
}
const check = (what, ok) => {
  if (!ok) throw new Error(`FAILED: ${what}`)
  console.log(`ok   ${what}`)
}
const waitFor = async (what, fn, ms = 60_000) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await Promise.resolve(fn()).catch(() => false)) return console.log(`ok   ${what}`)
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`FAILED: ${what} (timed out)`)
}
const rpc = async (method, params = {}) => {
  const res = await fetch('http://127.0.0.1:4747/rpc', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params })
  })
  const reply = await res.json()
  if (!reply.ok) throw new Error(`${method}: ${reply.error}`)
  return reply.result
}
const outputState = async () =>
  (await rpc('state.get')).snapshot.workers.find((w) => w.nodeIds.at(-1) === 'hls')?.state
const playlist = () => readFileSync(join(hls, 'playlist.m3u8'), 'utf8')
const opens = (host) =>
  new Promise((resolve) => {
    const socket = connect({ host, port: 4747, timeout: 3000 })
    const done = (answer) => {
      socket.destroy()
      resolve(answer)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })

const node = (id, type, x, config) => ({ id, type, position: { x, y: 0 }, config })
const chain = [
  node('bars', 'input.testPattern', 0, { width: 640, height: 360, tone: true }),
  node('title', 'filter.text', 1, { text: 'Coil in a container' }),
  node('clock', 'filter.clock', 2, {}),
  node('loudness', 'filter.loudness', 3, {}),
  node('encoder', 'process.encode', 4, { width: 640, height: 360 }),
  node('hls', 'output.hls', 5, { dir: '/media/hls' })
]
const doc = {
  schemaVersion: 1,
  id: 'docker-smoke',
  name: 'Docker smoke test',
  nodes: chain,
  edges: chain.slice(1).map((n, i) => ({ id: `e${i}`, source: chain[i].id, target: n.id }))
}

try {
  compose('up', '--detach', '--wait', '--wait-timeout', '90')
  check('the container starts and reports healthy', true)
  check('the editor page is served', (await fetch('http://127.0.0.1:4747/')).ok)
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i?.family === 'IPv4' && !i.internal)?.address
  check('this machine has an address to try from outside', lan !== undefined)
  check('the editor cannot be reached on that address', !(await opens(lan)))

  await rpc('secrets.set', { id: 'platform_key', value: streamKey })
  const applied = await rpc('engine.apply', { doc })
  if (!applied.ok) console.log(applied.diagnostics)
  check('a pipeline with text, a clock and loudness starts', applied.ok)
  await waitFor('it writes video to the media folder', () => readdirSync(hls).some((f) => f.endsWith('.ts')))

  const before = playlist()
  compose('exec', '-T', 'coil', 'pkill', '-KILL', '-x', 'node')
  await waitFor('after a crash the pipeline comes back', async () => {
    return playlist() !== before && (await outputState()) === 'running'
  })
  const state = await rpc('state.get')
  check('its stream key is still there', state.secretIds.includes('platform_key') && state.secretsPersist)
  const stored = compose('exec', '-T', 'coil', 'cat', '/data/app/keys.json')
  check('the key is not on disk in the clear', stored.includes('platform_key') && !stored.includes(streamKey))
  check('the key is not in the container log', !compose('logs').includes(streamKey))

  compose('stop')
  check('it stops cleanly', compose('ps', '--all', '--format', '{{.ExitCode}}').trim() === '0')
  compose('up', '--detach', '--wait', '--wait-timeout', '90')
  await waitFor('it comes back after the container was stopped and started', async () => {
    return (await outputState()) === 'running'
  })

  await rpc('engine.stop')
  compose('restart')
  await waitFor('the editor answers again', () => rpc('state.get'))
  await new Promise((r) => setTimeout(r, 3000))
  check('a pipeline the operator stopped stays stopped', (await rpc('state.get')).snapshot.status === 'idle')
  console.log('Docker smoke test passed')
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  try {
    // The editor address in the log holds this run's throwaway token only.
    console.error(compose('logs', '--tail', '80'))
  } catch {
    // The container never existed.
  }
  process.exitCode = 1
} finally {
  compose('down', '--volumes')
}
