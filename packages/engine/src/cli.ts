#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, watchFile } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { blocks } from '@coil/blocks'
import { hasErrors } from '@coil/schema'
import type { Diagnostic, EngineSnapshot, PlanDiff, WorkerSnapshot } from '@coil/schema'
import { defaultStateDir } from './binaries'
import { Engine } from './engine'
import type { Secrets } from './engine'
import { ingestAddress } from './hub/config'
import { startHostServer } from './host/server'
import { KeyedSecretStore, readVaultKey } from './host/keyed-secrets'
import { HostService, MemorySecretStore } from './host/service'

const USAGE = `coil: run a Coil pipeline without the desktop app

Usage:
  coil run <pipeline.json> [options]   Start the pipeline and keep it running (Ctrl+C to stop)
  coil plan <pipeline.json>            Show what would run, without starting anything
  coil preflight <pipeline.json>       Check the pipeline and this machine, without starting anything
  coil serve [options]                 Run the visual editor's backend and serve the editor locally
  coil blocks                          List the available block types

Options:
  --secrets <file>     JSON file mapping secret ids to values, e.g. {"twitch_key": "live_123…"}
                       (a secret can also come from the environment as COIL_SECRET_<id>)
  --state-dir <dir>    Where to keep logs and working files
  --watch              Re-apply the pipeline file whenever it changes (live edit)
  --duration <sec>     Stop after this many seconds
  --json               Print engine events as JSON lines instead of text
  --verbose            Also print worker log lines

Options for serve:
  --port <n>           Port to listen on, loopback only (default 4747)
  --open               Open the editor in your browser
  --resume             Bring back what was running after a crash or a reboot. Held outputs stay held,
                       and a pipeline you stopped stays stopped
  --vault-key <file>   Keep stream keys across restarts, encrypted with the text in this file
                       (or set COIL_VAULT_KEY_FILE). Without it they are held in memory only
`

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    secrets: { type: 'string' },
    'state-dir': { type: 'string' },
    watch: { type: 'boolean', default: false },
    duration: { type: 'string' },
    json: { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
    port: { type: 'string' },
    open: { type: 'boolean', default: false },
    resume: { type: 'boolean', default: false },
    'vault-key': { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false }
  }
})

const out = (line: string) => process.stdout.write(line + '\n')
const stamp = () => new Date().toTimeString().slice(0, 8)

function readJson(file: string, what: string): unknown {
  let text: string
  try {
    text = readFileSync(resolve(file), 'utf8')
  } catch (err) {
    throw new Error(`Cannot read ${what} ${file} (${(err as NodeJS.ErrnoException).code ?? 'I/O error'})`)
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
  } catch {
    // JSON.parse errors can quote the file, including the contents of a secrets file.
    throw new Error(`Cannot read ${what} ${file} (invalid JSON)`)
  }
}

function loadSecrets(): Secrets {
  const secrets: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('COIL_SECRET_') && value !== undefined)
      secrets[key.slice('COIL_SECRET_'.length)] = value
  }
  if (flags.secrets) {
    const file = readJson(flags.secrets, 'secrets file')
    if (typeof file !== 'object' || file === null || Array.isArray(file)) {
      process.stderr.write('The secrets file must be a JSON object of id → value\n')
      process.exit(2)
    }
    for (const [key, value] of Object.entries(file)) if (typeof value === 'string') secrets[key] = value
  }
  return secrets
}

function printDiagnostics(diagnostics: readonly Diagnostic[]): void {
  for (const d of diagnostics) {
    out(`  ${d.severity === 'error' ? 'ERROR  ' : 'warning'} ${d.nodeId ? `[${d.nodeId}] ` : ''}${d.message}`)
  }
}

function describeDiff(diff: PlanDiff): string[] {
  const names = (refs: { label: string; nodeIds: string[] }[]) =>
    refs.map((r) => `${r.label} [${r.nodeIds.join(',')}]`).join('; ')
  const lines: string[] = []
  if (diff.start.length) lines.push(`start:     ${names(diff.start)}`)
  if (diff.restart.length) lines.push(`restart:   ${names(diff.restart)}`)
  if (diff.stop.length) lines.push(`stop:      ${names(diff.stop)}`)
  if (diff.unchanged.length) lines.push(`untouched: ${names(diff.unchanged)}`)
  if (diff.hub.listenersChange) lines.push('ingest listeners change: every stream reconnects briefly')
  if (diff.interruptedNodeIds.length) lines.push(`interrupts: ${diff.interruptedNodeIds.join(', ')}`)
  return lines
}

function workerLine(w: WorkerSnapshot): string {
  const s = w.stats
  const stats = s
    ? [
        s.fps !== undefined && s.fps > 0 ? `${s.fps.toFixed(0)} fps` : '',
        s.bitrateKbps !== undefined ? `${s.bitrateKbps.toFixed(0)} kbps` : '',
        s.speed !== undefined ? `${s.speed.toFixed(2)}x` : '',
        s.driftMs !== undefined ? `drift ${s.driftMs} ms` : ''
      ]
        .filter(Boolean)
        .join('  ')
    : ''
  const detail =
    w.state === 'waiting' && w.waitingFor
      ? `waiting for ${w.waitingFor}`
      : w.state === 'backoff' && w.lastExit
        ? `${w.lastExit.reason}${w.lastExit.message ? ': ' + w.lastExit.message : ''}`
        : stats
  return `${w.id.padEnd(28)} ${w.state.padEnd(9)} restarts=${w.restarts}  ${detail}`
}

function lanAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) return i.address
  }
  return '127.0.0.1'
}

async function run(docPath: string): Promise<void> {
  const secrets = loadSecrets()
  const engine = new Engine(flags['state-dir'] ? { stateDir: resolve(flags['state-dir']) } : {})
  const lastState = new Map<string, string>()
  let latest: EngineSnapshot | undefined

  engine.on((event) => {
    if (flags.json) {
      if (event.type !== 'log' || flags.verbose) out(JSON.stringify(event))
      return
    }
    if (event.type === 'alert') out(`[${stamp()}] ${event.severity.toUpperCase()}: ${event.message}`)
    else if (event.type === 'log' && flags.verbose)
      out(`[${stamp()}]   ${event.log.workerId}: ${event.log.line}`)
    else if (event.type === 'snapshot') {
      latest = event.snapshot
      const all = [...(event.snapshot.hub ? [event.snapshot.hub] : []), ...event.snapshot.workers]
      for (const w of all) {
        const key = `${w.state}|${w.waitingFor ?? ''}`
        if (lastState.get(w.id) === key) continue
        lastState.set(w.id, key)
        out(`[${stamp()}] ${workerLine(w)}`)
      }
    }
  })

  const apply = async (): Promise<boolean> => {
    const result = await engine.apply(readJson(docPath, 'pipeline'), secrets)
    if (!flags.json) {
      printDiagnostics(result.diagnostics)
      if (result.diff) for (const line of describeDiff(result.diff)) out(`[${stamp()}] ${line}`)
    }
    return result.ok
  }

  let stopping = false
  const shutdown = async (code: number) => {
    if (stopping) process.exit(1) // Second Ctrl+C: stop waiting.
    stopping = true
    if (!flags.json) out(`[${stamp()}] stopping…`)
    await engine.shutdown()
    process.exit(code)
  }
  process.on('SIGINT', () => void shutdown(0))
  process.on('SIGTERM', () => void shutdown(0))

  let started = false
  try {
    started = await apply()
  } finally {
    if (!started) await engine.shutdown()
  }
  if (!started) {
    process.exit(1)
  }

  if (!flags.json) {
    for (const ingest of engine.getSnapshot().ingests) {
      const host = ingest.exposure === 'lan' ? lanAddress() : '127.0.0.1'
      const address = ingestAddress(ingest, host, '<stream key>')
      out(`[${stamp()}] ingest [${ingest.nodeId}] server: ${address.server}`)
      if (address.streamKey) out(`[${stamp()}] ingest [${ingest.nodeId}] stream key: ${address.streamKey}`)
    }
    setInterval(() => {
      if (!latest || stopping) return
      for (const w of latest.workers)
        if (w.state === 'running' || w.state === 'degraded') out(`[${stamp()}] ${workerLine(w)}`)
    }, 5000).unref()
  }

  if (flags.watch) {
    // A save can temporarily truncate or replace the watched file. Never let an unreadable edit
    // take down the last good show. Collapse edits made while a previous apply is still settling.
    let applying = false
    let pending = false
    const reload = async () => {
      if (applying) {
        pending = true
        return
      }
      applying = true
      try {
        do {
          pending = false
          if (stopping) break
          if (!flags.json) out(`[${stamp()}] pipeline file changed, applying…`)
          try {
            if (await apply()) continue
          } catch (err) {
            const message = err instanceof Error ? err.message : 'Could not read pipeline'
            if (!flags.json) process.stderr.write(`${message}\n`)
          }
          const message = 'Pipeline update failed. Check the file and save it again.'
          if (flags.json) out(JSON.stringify({ type: 'alert', at: Date.now(), severity: 'error', message }))
          else out(`[${stamp()}] ERROR: ${message}`)
        } while (pending)
      } finally {
        applying = false
      }
    }
    watchFile(resolve(docPath), { interval: 500 }, () => {
      if (!stopping) void reload()
    })
  }
  if (flags.duration) setTimeout(() => void shutdown(0), Number(flags.duration) * 1000)
}

function openInBrowser(url: string): void {
  // The URL is passed as a single argument, never through a shell command line.
  const [cmd, args]: [string, string[]] =
    process.platform === 'win32'
      ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]]
  spawn(cmd, args, { stdio: 'ignore', detached: true }).unref()
}

async function serve(): Promise<void> {
  const stateDir = flags['state-dir'] ? resolve(flags['state-dir']) : defaultStateDir()
  const appDir = join(stateDir, 'app')
  const keyFile = flags['vault-key'] ?? process.env.COIL_VAULT_KEY_FILE
  const vaultKey = keyFile ? readVaultKey(resolve(keyFile)) : undefined
  const engine = new Engine({ stateDir })
  // Claims the state folder: nothing in it is read or written before this.
  await engine.init()
  const keyed = vaultKey
    ? await KeyedSecretStore.open(join(appDir, 'keys.json'), vaultKey, loadSecrets())
    : undefined
  const host = new HostService({
    engine,
    secrets: keyed ?? new MemorySecretStore(loadSecrets()),
    appDir,
    remember: flags.resume
  })
  // The built editor, when this is run from a checkout.
  const built = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'apps', 'desktop', 'dist')
  const devOrigin = process.env.COIL_DEV_ORIGIN
  const server = await startHostServer({
    host,
    port: flags.port ? Number(flags.port) : 4747,
    ...(process.env.COIL_TOKEN ? { token: process.env.COIL_TOKEN } : {}),
    ...(existsSync(join(built, 'index.html')) ? { staticDir: built } : {}),
    ...(devOrigin ? { allowedOrigins: [devOrigin] } : {})
  })

  let stopping = false
  const shutdown = async () => {
    if (stopping) process.exit(1)
    stopping = true
    out('stopping…')
    await server.close()
    host.dispose()
    await engine.shutdown()
    await keyed?.flush()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())

  if (flags.resume)
    void host.resume().then((result) => {
      if (!result || stopping) return
      out(result.ok ? 'Brought back the pipeline that was running.' : 'Could not bring the pipeline back:')
      printDiagnostics(result.diagnostics)
    })

  if (devOrigin) {
    out(`Coil backend listening on 127.0.0.1:${server.port} for the dev server at ${devOrigin}`)
    return
  }
  out(`Coil editor: ${server.url}`)
  out('This address contains an access token. Anyone who has it can control your pipeline; do not share it.')
  out(
    keyed
      ? 'Press Ctrl+C to stop. Stream keys entered in the editor are kept, encrypted.'
      : 'Press Ctrl+C to stop. Stream keys entered in the editor are kept in memory until then.'
  )
  if (flags.open) openInBrowser(server.url)
}

async function main(): Promise<void> {
  const [command, docPath] = positionals
  if (flags.help || !command) {
    out(USAGE)
    return
  }
  if (command === 'blocks') {
    for (const b of blocks) out(`${b.type.padEnd(20)} ${b.category.padEnd(8)} ${b.ui.description}`)
    return
  }
  if (command === 'serve') return serve()
  if (!docPath) {
    process.stderr.write(USAGE)
    process.exit(2)
  }
  if (command === 'run') return run(docPath)

  const engine = new Engine({
    logFiles: false,
    ...(flags['state-dir'] ? { stateDir: resolve(flags['state-dir']) } : {})
  })
  const doc = readJson(docPath, 'pipeline')
  if (command === 'plan') {
    const result = engine.plan(doc, loadSecrets())
    printDiagnostics(result.diagnostics)
    for (const p of result.plan.hubPaths) {
      out(
        `hub path ${p.name}${p.alwaysAvailable ? '  (always available)' : ''}${p.ingest ? `  (${p.ingest.protocol} ingest on port ${p.ingest.port})` : ''}`
      )
    }
    for (const s of result.plan.switches ?? []) {
      const rule =
        s.mode === 'auto'
          ? `to backup after ${s.switchAfterSec} s without main, back after ${s.returnAfterSec} s with it`
          : `held on ${s.mode}`
      out(`switch ${s.nodeId}: main ${s.main}, backup ${s.backup}  (${rule})`)
    }
    for (const c of engine.describeCommands(result.plan))
      out(`\n${c.id}  (${c.label})\n  ${c.command.join(' ')}`)
    await engine.shutdown()
    process.exit(hasErrors(result.diagnostics) ? 1 : 0)
  }
  if (command === 'preflight') {
    const diagnostics = await engine.preflight(doc, loadSecrets())
    printDiagnostics(diagnostics)
    if (!hasErrors(diagnostics)) out('OK: this pipeline can start')
    await engine.shutdown()
    process.exit(hasErrors(diagnostics) ? 1 : 0)
  }
  process.stderr.write(`Unknown command "${command}"\n\n${USAGE}`)
  process.exit(2)
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : 'Could not run Coil'}\n`)
  process.exitCode = 2
})
