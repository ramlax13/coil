import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { hasErrors, HostMethods, NodeIdSchema } from '@coil/schema'
import type { HostEvent, HostMethod, HostParams, HostResult, PreviewSink } from '@coil/schema'
import type { Engine } from '../engine'
import { ingestAddress, listenerAddress } from '../hub/config'

/** Where secret values live. The host never hands values back to a UI; it only uses them to run pipelines. */
export interface SecretStore {
  /** True if values survive a restart. */
  readonly persistent: boolean
  ids(): string[]
  all(): Record<string, string>
  set(id: string, value: string): void
  delete(id: string): void
}

/** Secrets held in memory for the life of the process. Nothing is written to disk. */
export class MemorySecretStore implements SecretStore {
  readonly persistent = false
  private readonly values = new Map<string, string>()

  constructor(initial: Readonly<Record<string, string>> = {}) {
    for (const [id, value] of Object.entries(initial)) this.values.set(id, value)
  }
  ids(): string[] {
    return [...this.values.keys()].sort()
  }
  all(): Record<string, string> {
    return Object.fromEntries(this.values)
  }
  set(id: string, value: string): void {
    this.values.set(id, value)
  }
  delete(id: string): void {
    this.values.delete(id)
  }
}

export class HostError extends Error {
  constructor(
    readonly code: 'unknown-method' | 'bad-params',
    message: string
  ) {
    super(message)
  }
}

export interface HostServiceOptions {
  engine: Engine
  secrets: SecretStore
  /** Directory for the autosaved pipeline. */
  appDir: string
}

function lanAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) return i.address
  }
  return '127.0.0.1'
}

/**
 * Implements the host API on top of an Engine. A transport (HTTP, Electron
 * IPC) hands it a method name and untrusted parameters; it validates them and
 * does the work. Keeping this free of any transport means every client gets
 * the same behavior and the same checks.
 */
export class HostService {
  private readonly listeners = new Set<(event: HostEvent) => void>()
  private readonly docPath: string
  private readonly stopListening: () => void

  constructor(private readonly opts: HostServiceOptions) {
    mkdirSync(opts.appDir, { recursive: true })
    this.docPath = join(opts.appDir, 'pipeline.json')
    this.stopListening = opts.engine.on((event) => this.emit(event))
  }

  on(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.stopListening()
    this.listeners.clear()
  }

  /**
   * Watch a block: pictures, audio levels and status go to `sink` until the returned function is
   * called. A preview is a stream rather than a call, so each transport carries it its own way
   * (the HTTP server as a long response); this is the one place its input is checked.
   */
  openPreview(rawNodeId: unknown, sink: PreviewSink): () => void {
    const nodeId = NodeIdSchema.safeParse(rawNodeId)
    if (!nodeId.success) throw new HostError('bad-params', 'preview: not a block id')
    return this.opts.engine.openPreview(nodeId.data, sink)
  }

  /** Run one host method. `rawParams` is untrusted and is validated against the method's schema first. */
  async call(method: string, rawParams: unknown): Promise<unknown> {
    if (!Object.hasOwn(HostMethods, method))
      throw new HostError('unknown-method', `Unknown method "${method}"`)
    const name = method as HostMethod
    const parsed = HostMethods[name].params.safeParse(rawParams ?? {})
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new HostError(
        'bad-params',
        `${method}: ${issue?.path.join('.') ?? ''} ${issue?.message ?? 'invalid parameters'}`
      )
    }
    return this.handlers[name](parsed.data as never)
  }

  private readonly handlers: {
    [M in HostMethod]: (
      params: ReturnType<(typeof HostMethods)[M]['params']['parse']>
    ) => HostResult<M> | Promise<HostResult<M>>
  } = {
    'state.get': () => ({
      snapshot: this.opts.engine.getSnapshot(),
      doc: this.readDoc(),
      secretIds: this.opts.secrets.ids(),
      secretsPersist: this.opts.secrets.persistent
    }),

    'doc.save': ({ doc }) => {
      // Atomic: a crash mid-write must not cost the user their pipeline.
      const tmp = this.docPath + '.tmp'
      writeFileSync(tmp, JSON.stringify(doc, null, 2))
      renameSync(tmp, this.docPath)
      return null
    },

    'engine.plan': async ({ doc }) => {
      const secrets = this.opts.secrets.all()
      const result = this.opts.engine.plan(doc, secrets)
      // Include the pre-start checks (missing file, missing key, port in use), so the editor can show
      // what would block Start before the user presses it.
      const diagnostics = await this.opts.engine.preflight(doc, secrets)
      return {
        plan: result.plan,
        diagnostics,
        // Asked a second time only when Start is blocked: would it start with the outputs held?
        canPreview:
          !hasErrors(diagnostics) || !hasErrors(await this.opts.engine.preflight(doc, secrets, 'hold')),
        ...(result.diff ? { diff: result.diff } : {}),
        commands: this.opts.engine.describeCommands(result.plan)
      }
    },

    'engine.apply': ({ doc, outputs }) =>
      this.opts.engine.apply(doc, this.opts.secrets.all(), outputs ? { outputs } : {}),

    'engine.setRunning': (change) => this.opts.engine.setRunning(change, this.opts.secrets.all()),

    'engine.rename': ({ names }) => {
      this.opts.engine.rename(names)
      return null
    },

    'engine.stop': async () => {
      await this.opts.engine.stop()
      return null
    },

    'engine.restartWorker': ({ id }) => this.opts.engine.restartWorker(id),

    'engine.logTail': ({ workerId, count }) => this.opts.engine.logTail(workerId, count),

    'secrets.set': ({ id, value }) => {
      this.opts.secrets.set(id, value)
      this.emit({ type: 'secrets', secretIds: this.opts.secrets.ids() })
      return null
    },

    'secrets.delete': ({ id }) => {
      this.opts.secrets.delete(id)
      this.emit({ type: 'secrets', secretIds: this.opts.secrets.ids() })
      return null
    },

    'ingest.address': ({ nodeId }) => {
      const info = this.opts.engine.getSnapshot().ingests.find((i) => i.nodeId === nodeId)
      if (!info) return null
      const keyId = this.opts.engine.ingestKeyId(nodeId)
      const key = keyId ? this.opts.secrets.all()[keyId] : undefined
      if (key === undefined) return null
      return ingestAddress(info, info.exposure === 'lan' ? lanAddress() : '127.0.0.1', key)
    },

    'listener.address': ({ nodeId }) => {
      const info = this.opts.engine.listenerInfo(nodeId)
      const key = info ? this.opts.secrets.all()[info.keyId] : undefined
      if (!info || key === undefined) return null
      const host = info.exposure === 'lan' ? lanAddress() : '127.0.0.1'
      return { url: listenerAddress({ nodeId, port: info.port }, info.path, host, key) }
    },

    'devices.list': () => this.opts.engine.listDevices(),

    'source.probe': ({ nodeId, type, config }) =>
      this.opts.engine.probeSource(type, config, this.opts.secrets.all(), nodeId)
  }

  private readDoc(): unknown {
    try {
      return JSON.parse(readFileSync(this.docPath, 'utf8')) as unknown
    } catch {
      return null
    }
  }

  private emit(event: HostEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // One broken client must not affect the others.
      }
    }
  }
}

/** Typed convenience for in-process callers and tests. */
export const callHost = <M extends HostMethod>(host: HostService, method: M, params: HostParams<M>) =>
  host.call(method, params) as Promise<HostResult<M>>
