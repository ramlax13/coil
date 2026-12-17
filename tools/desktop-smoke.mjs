#!/usr/bin/env node
// End-to-end check of the built desktop app: starts the real Electron shell with a working folder of
// its own, drives the window over the DevTools protocol, runs a pipeline, and checks what the shell
// is responsible for: a sandboxed page, the file chooser bridge, keys encrypted at rest, a page reload
// that leaves the stream alone, and a clean exit.
//
//   npm run build:desktop && node tools/desktop-smoke.mjs [--keep] [--screenshot <file.png>]
//   node tools/desktop-smoke.mjs --exe <packaged app>     to check a packaged build instead
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const appDir = join(root, 'apps', 'desktop')
const electron = createRequire(import.meta.url)('electron')
const args = process.argv.slice(2)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const screenshotFile = option('--screenshot')
// A packaged app is its own executable; from a checkout, Electron is pointed at the app folder.
const packagedExe = option('--exe')
const SECRET = 'smoke-test-key-7f3a91'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (line) => console.log(`[desktop-smoke] ${line}`)

async function waitFor(what, fn, timeoutMs = 30_000) {
  const started = Date.now()
  for (;;) {
    try {
      const value = await fn()
      if (value) return value
    } catch {
      // Not there yet.
    }
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await sleep(250)
  }
}

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

/** One launch of the app, with a DevTools connection to its window. */
async function launch(workDir) {
  const debugPort = await freePort()
  const [command, appArgs] = packagedExe ? [packagedExe, []] : [electron, [appDir]]
  const child = spawn(command, [...appArgs, `--remote-debugging-port=${debugPort}`], {
    env: { ...process.env, COIL_DESKTOP_DIR: workDir },
    stdio: ['ignore', 'inherit', 'inherit']
  })
  let exited = false
  const exit = new Promise((resolve) =>
    child.once('exit', (code) => {
      exited = true
      resolve(code)
    })
  )

  const target = await waitFor('the editor window', async () => {
    if (exited) throw new Error('the app exited')
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
    return list.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1'))
  })
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = () => reject(new Error('could not connect to the window'))
  })
  let nextId = 1
  const pending = new Map()
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) waiter.reject(new Error(message.error.message))
    else waiter.resolve(message.result)
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  /** Evaluate an expression in the page and return its value. */
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    }
    return result.result.value
  }
  /** Call the host API the way the editor does: from the page, with the page's token. */
  const rpc = (method, params = {}) =>
    evaluate(`fetch('/rpc', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + sessionStorage.getItem('coil-token'),
        'Content-Type': 'application/json'
      },
      body: ${JSON.stringify(JSON.stringify({ method, params }))}
    }).then((r) => r.json()).then((b) => { if (!b.ok) throw new Error(b.error); return b.result })`)

  return { child, exit, send, evaluate, rpc, isRunning: () => !exited, socket }
}

function check(condition, what) {
  if (!condition) throw new Error(`FAILED: ${what}`)
  log(`ok: ${what}`)
}

const workDir = mkdtempSync(join(tmpdir(), 'coil-desktop-smoke-'))
const hlsDir = join(workDir, 'hls')
mkdirSync(hlsDir)
const downloads = join(workDir, 'reports')
mkdirSync(downloads)
const doc = {
  schemaVersion: 1,
  id: 'desktop-smoke',
  name: 'Desktop smoke test',
  nodes: [
    {
      id: 'bars',
      type: 'input.testPattern',
      position: { x: 0, y: 0 },
      config: { pattern: 'bars', width: 640, height: 360, fps: 30, tone: true, audioTrackCount: 1 }
    },
    {
      id: 'enc',
      type: 'process.encode',
      position: { x: 320, y: 0 },
      config: { width: 426, height: 240, fps: 30, videoBitrateKbps: 600, preset: 'ultrafast' }
    },
    {
      id: 'hls',
      type: 'output.hls',
      position: { x: 640, y: 0 },
      config: { dir: hlsDir, segmentSeconds: 1, playlistSize: 4, audioTrack: 1 }
    }
  ],
  edges: [
    { id: 'e1', source: 'bars', target: 'enc' },
    { id: 'e2', source: 'enc', target: 'hls' }
  ]
}

let app
let failed = false
try {
  log(`working folder: ${workDir}`)
  app = await launch(workDir)

  // --- the window ---
  await waitFor('the editor to load', () => app.evaluate(`!!document.querySelector('input[type=search]')`))
  check(
    await app.evaluate(`typeof window.coilShell?.pick === 'function'`),
    'the page has the file chooser bridge'
  )
  check(
    await app.evaluate(`typeof require === 'undefined' && typeof process === 'undefined'`),
    'the page has no access to Node (sandboxed, context-isolated)'
  )
  check(
    await app.evaluate(`!location.hash && !!sessionStorage.getItem('coil-token')`),
    'the access token was taken out of the address'
  )

  // --- keys ---
  let state = await app.rpc('state.get')
  check(state.secretsPersist === true, 'keys will be kept across restarts (OS encryption is available)')
  await app.rpc('secrets.set', { id: 'smoke_key', value: SECRET })
  const vaultFile = join(workDir, 'keys.json')
  await waitFor('the key vault to be written', () => existsSync(vaultFile))
  const vaultText = readFileSync(vaultFile, 'utf8')
  check(
    vaultText.includes('smoke_key') && !vaultText.includes(SECRET),
    'the key is on disk only in encrypted form'
  )

  // --- a pipeline, through the editor ---
  await app.rpc('doc.save', { doc })
  await app.send('Page.reload')
  await waitFor('the saved pipeline on the canvas', () =>
    app.evaluate(`document.querySelectorAll('.react-flow__node').length === 3`)
  )
  // Start is disabled until the editor has checked that the pipeline can run; a person waits for it
  // without noticing, and so must this.
  const startButton = `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Start')`
  await waitFor('Start to be enabled', () =>
    app.evaluate(`(() => { const b = ${startButton}; return !!b && !b.disabled })()`)
  )
  await app.evaluate(`${startButton}.click()`)
  state = await waitFor(
    'the pipeline to run',
    async () => {
      const s = await app.rpc('state.get')
      return s.snapshot.workers.length === 3 && s.snapshot.workers.every((w) => w.state === 'running') && s
    },
    60_000
  )
  check(true, 'Start in the window ran the pipeline: source, encoder and output are running')
  await waitFor('HLS on disk', () => existsSync(join(hlsDir, 'playlist.m3u8')))
  check(true, 'the output is writing HLS')
  const pids = state.snapshot.workers.map((w) => w.pid).join(',')

  // --- reloading the page must not touch the stream ---
  await app.send('Page.reload')
  await waitFor('the editor to come back', () =>
    app.evaluate(`document.querySelectorAll('.react-flow__node').length === 3`)
  )
  await sleep(1500)
  state = await app.rpc('state.get')
  check(
    state.snapshot.workers.map((w) => w.pid).join(',') === pids &&
      state.snapshot.workers.every((w) => w.state === 'running'),
    'a page reload left every process running, untouched'
  )

  if (screenshotFile) {
    await sleep(1500)
    const shot = await app.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(screenshotFile, Buffer.from(shot.data, 'base64'))
    log(`screenshot: ${screenshotFile}`)
  }

  const click = (name) =>
    app.evaluate(
      `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(name)} && !b.disabled && b.getClientRects().length).click()`
    )
  await waitFor('live output status', () =>
    app.evaluate(`document.querySelector('[aria-label="Applied outputs"]')?.innerText.includes('Writing')`)
  )
  await click('Activity')
  await waitFor('activity after reload', () =>
    app.evaluate(`document.querySelector('dialog[open]')?.innerText.includes('Pipeline started.')`)
  )
  check(true, 'the applied destination and engine events survived the page reload')
  if (screenshotFile) {
    await sleep(450)
    const shot = await app.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(screenshotFile + '.activity.png', Buffer.from(shot.data, 'base64'))
  }
  await app.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
  await click('Save diagnostics')
  const report = await waitFor('downloaded diagnostics', () => {
    const path = readdirSync(downloads).find((name) => /^coil-diagnostics-.*\.json$/.test(name))
    return path && JSON.parse(readFileSync(join(downloads, path), 'utf8'))
  })
  check(
    report.format === 'coil-diagnostics-v1' &&
      report.connected &&
      report.outputs.length === 1 &&
      report.outputs[0].state === 'running' &&
      report.workers.length === 4 &&
      ![
        SECRET,
        'smoke_key',
        'Desktop smoke test',
        'desktop-smoke',
        'playlist.m3u8',
        state.snapshot.planId
      ].some((marker) => JSON.stringify(report).includes(marker)),
    'the Activity download contains live measurements and omits keys, names, plan IDs and paths'
  )
  await click('Close')
  await click('Stop')
  await click('Keep running')
  state = await app.rpc('state.get')
  check(
    state.snapshot.workers.map((w) => w.pid).join(',') === pids,
    'cancelling Stop left the pipeline intact'
  )
  // --- stop, quit, and nothing left behind ---
  await click('Stop')
  await click('Stop all')
  await waitFor('the pipeline to stop', async () => (await app.rpc('state.get')).snapshot.status === 'idle')
  app.evaluate('window.close()').catch(() => {})
  const code = await Promise.race([app.exit, sleep(30_000).then(() => 'timeout')])
  check(code === 0, `closing the window quit the app cleanly (exit ${code})`)
  const registry = join(workDir, 'engine', 'children.json')
  const left = existsSync(registry) ? JSON.parse(readFileSync(registry, 'utf8')) : []
  check(left.length === 0, 'no engine process was left running')

  // --- second launch: the key and the pipeline are still there ---
  app = await launch(workDir)
  await waitFor('the editor to load again', () =>
    app.evaluate(`document.querySelectorAll('.react-flow__node').length === 3`)
  )
  state = await app.rpc('state.get')
  check(state.secretIds.includes('smoke_key'), 'the key survived the restart')
  check(state.doc?.id === 'desktop-smoke', 'the pipeline survived the restart')
  check(state.snapshot.status === 'idle', 'nothing starts by itself on launch')

  // Edit a held destination. An unapplied edit must never release the old destination.
  const changedDir = join(workDir, 'updated')
  mkdirSync(changedDir)
  const enabled = (name) =>
    app.evaluate(
      `[...document.querySelectorAll('button')].some(b=>b.textContent.trim()===${JSON.stringify(name)} && !b.disabled && b.getClientRects().length)`
    )
  await waitFor('Preview enabled', () => enabled('Preview'))
  await click('Preview')
  await waitFor('preview ready', () => enabled('Start the output'))
  await app.evaluate(`document.querySelector('.react-flow__node[data-id="hls"]').click()`)
  await waitFor('HLS folder field', () =>
    app.evaluate(
      `[...document.querySelectorAll('aside input')].some(el=>el.value===${JSON.stringify(hlsDir)})`
    )
  )
  await app.evaluate(`(() => {
    const input = [...document.querySelectorAll('aside input')].find(el=>el.value===${JSON.stringify(hlsDir)})
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input,${JSON.stringify(changedDir)})
    input.dispatchEvent(new Event('input', {bubbles:true}))
  })()`)
  await waitFor('held edit to require Apply', () => enabled('Apply changes'))
  check(
    !(await enabled('Start the output')) &&
      !(await app.evaluate(`!!document.querySelector('button[aria-label="Start HLS to folder"]')`)),
    'a pending destination cannot start from the toolbar or block'
  )
  await click('Apply changes')
  await waitFor('applied destination to be ready', () => enabled('Start the output'))
  check(!existsSync(join(changedDir, 'playlist.m3u8')), 'Apply kept the edited destination held')
  await click('Start the output')
  await waitFor('HLS at the edited destination', () => existsSync(join(changedDir, 'playlist.m3u8')))
  check(true, 'explicit Start wrote the edited destination')
  await click('Stop')
  await click('Stop all')
  await waitFor(
    'Preview pipeline stopped',
    async () => (await app.rpc('state.get')).snapshot.status === 'idle'
  )
  app.evaluate('window.close()').catch(() => {})
  const second = await Promise.race([app.exit, sleep(30_000).then(() => 'timeout')])
  check(second === 0, `the second run quit cleanly (exit ${second})`)
  log('all checks passed')
} catch (err) {
  failed = true
  console.error(`[desktop-smoke] ${err instanceof Error ? err.message : String(err)}`)
  // Say what the engine and the page thought was going on, while they can still be asked.
  if (app?.isRunning()) {
    try {
      const { snapshot } = await app.rpc('state.get')
      console.error(`[desktop-smoke] engine: ${snapshot.status}`, JSON.stringify(snapshot.diagnostics))
      for (const w of snapshot.workers)
        console.error(`[desktop-smoke]   ${w.id}: ${w.state}`, w.lastExit ?? '')
      const plan = await app.rpc('engine.plan', { doc })
      console.error(`[desktop-smoke] plan:`, JSON.stringify(plan.diagnostics))
      console.error(`[desktop-smoke] page:`, await app.evaluate('document.body.innerText.slice(0, 600)'))
    } catch {
      // The app is past answering.
    }
  }
  if (app?.isRunning()) {
    try {
      await app.rpc('engine.stop')
      await app.evaluate('window.close()').catch(() => {})
      await Promise.race([app.exit, sleep(5000)])
    } catch {
      /* the app is already going away */
    }
    if (app.isRunning()) app.child.kill()
  }
} finally {
  if (!args.includes('--keep')) {
    await sleep(500)
    try {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
    } catch {
      // A file still held by the OS; the folder is in the temp directory.
    }
  }
}
process.exit(failed ? 1 : 0)
