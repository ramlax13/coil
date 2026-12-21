import { Engine, HostService, startHostServer } from '@coil/engine'
import type { HostServer, SecretStore } from '@coil/engine'
import type { FromEngine, StartMessage, ToEngine } from './protocol'

/**
 * The engine's own process, started by the Electron main process.
 *
 * It runs the same engine, host service and loopback host server as
 * `coil serve`, so the desktop app and the browser editor behave
 * identically. What the shell adds arrives in the start message: where to keep
 * state, and the keys the main process decrypted.
 */

const port = process.parentPort
const send = (message: FromEngine): void => port.postMessage(message)

/** Keys in memory here; every change is also sent to the main process, which owns the encrypted copy. */
class MirroredSecrets implements SecretStore {
  private readonly values: Map<string, string>

  constructor(
    initial: Record<string, string>,
    readonly persistent: boolean
  ) {
    this.values = new Map(Object.entries(initial))
  }
  ids(): string[] {
    return [...this.values.keys()].sort()
  }
  all(): Record<string, string> {
    return Object.fromEntries(this.values)
  }
  set(id: string, value: string): void {
    this.values.set(id, value)
    send({ type: 'secret-set', id, value })
  }
  delete(id: string): void {
    this.values.delete(id)
    send({ type: 'secret-delete', id })
  }
}

let engine: Engine | undefined
let host: HostService | undefined
let server: HostServer | undefined
let stopping = false

async function start(message: StartMessage): Promise<void> {
  engine = new Engine({
    stateDir: message.stateDir,
    ...(message.mediamtx ? { binaries: { mediamtx: message.mediamtx } } : {})
  })
  // A crashed utility process can leave publishers running. Reap them before telling the operator
  // we are idle, even if they never press Start again.
  await engine.init()
  host = new HostService({
    engine,
    secrets: new MirroredSecrets(message.secrets, message.secretsPersist),
    appDir: message.appDir
  })
  let running = false
  engine.on((event) => {
    if (event.type !== 'snapshot') return
    const now = event.snapshot.status !== 'idle'
    if (now !== running) send({ type: 'status', running: (running = now) })
  })
  // Port 0: any free loopback port. The window is the only client and is told the address.
  server = await startHostServer({ host, port: 0, staticDir: message.staticDir })
  send({ type: 'ready', url: server.url })
}

async function shutdown(): Promise<void> {
  if (stopping) return
  stopping = true
  try {
    await server?.close()
    host?.dispose()
    // Stops every worker and the hub, and waits for them to be gone.
    await engine?.shutdown()
  } finally {
    send({ type: 'stopped' })
    process.exit(0)
  }
}

port.on('message', (event) => {
  const message = event.data as ToEngine
  if (message.type === 'start') {
    start(message).catch((err: unknown) => {
      send({ type: 'fatal', message: err instanceof Error ? err.message : String(err) })
      process.exit(1)
    })
  } else if (message.type === 'shutdown') {
    void shutdown()
  }
})
