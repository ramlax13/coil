#!/usr/bin/env node
// Development mode: the engine's host server and the editor's Vite dev server, side by side.
// Vite proxies API calls to the host, so the browser only ever talks to one origin.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const UI_PORT = Number(process.env.COIL_UI_PORT ?? 5173)
const API_PORT = Number(process.env.COIL_API_PORT ?? 5174)
// A fresh token per run, handed to both sides through the environment.
const token = randomBytes(24).toString('base64url')

const children = []
function run(name, script, args, env) {
  // Start Node directly on the tool's entry file: no shell, so no quoting pitfalls on Windows.
  const child = spawn(process.execPath, [script, ...args], {
    cwd: env.cwd ?? root,
    env: { ...process.env, ...env.vars },
    stdio: 'inherit'
  })
  child.on('exit', (code) => {
    console.log(`[dev] ${name} exited (${code ?? 'killed'})`)
    shutdown(code ?? 1)
  })
  children.push(child)
}

let stopping = false
function shutdown(code) {
  if (stopping) return
  stopping = true
  for (const child of children) child.kill()
  setTimeout(() => process.exit(code), 500)
}
process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

run(
  'backend',
  join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  ['packages/engine/src/cli.ts', 'serve', '--port', String(API_PORT)],
  {
    vars: { COIL_TOKEN: token, COIL_DEV_ORIGIN: `http://localhost:${UI_PORT}` }
  }
)
run(
  'editor',
  join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
  ['--port', String(UI_PORT), '--strictPort'],
  {
    cwd: join(root, 'apps', 'desktop'),
    vars: { VITE_COIL_TOKEN: token, COIL_API_PORT: String(API_PORT) }
  }
)
