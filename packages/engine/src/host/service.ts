import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { hasErrors, HostMethods, NodeIdSchema } from '@coil/schema'
import type {
  FfmpegInstall,
  FfmpegStatus,
  HostEvent,
  HostMethod,
  HostParams,
  HostResult,
  PreviewSink
} from '@coil/schema'
import { z } from 'zod'
import type { ApplyResult, Engine } from '../engine'
import { InstallError } from '../ffmpeg-install'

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
  /** Record what is running, so `resume` can bring it back after a crash or a reboot. */
  remember?: boolean
}

/** What was running, kept apart from the autosaved pipeline, which may hold edits never applied. */
const RunRecordSchema = z.object({
  version: z.literal(1),
  doc: z.unknown(),
  outputs: z.enum(['run', 'hold']),
  overrides: z.record(z.string(), z.boolean())
})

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
  private readonly runPath: string
  private install: FfmpegInstall | null = null
  private installError: string | null = null
  private readonly stopListening: () => void

  constructor(private readonly opts: HostServiceOptions) {
    mkdirSync(opts.appDir, { recursive: true })
    this.docPath = join(opts.appDir, 'pipeline.json')
    this.runPath = join(opts.appDir, 'running.json')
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
   * Bring back what was running when this process last ended without being told to stop. Null if
   * nothing was. An output that was held or stopped stays off. The record is kept if the start is
   * refused, so the next restart tries again.
   */
  async resume(): Promise<ApplyResult | null> {
    let text: string
    try {
      text = readFileSync(this.runPath, 'utf8')
    } catch {
      return null
    }
    let record: z.infer<typeof RunRecordSchema>
    try {
      record = RunRecordSchema.parse(JSON.parse(text))
    } catch {
      // Never guess at what should go on air.
      const message = 'The record of what was running is damaged, so nothing was started.'
      return { ok: false, diagnostics: [{ severity: 'error', code: 'resume.damaged', message }] }
    }
    return this.opts.engine.apply(record.doc, this.opts.secrets.all(), {
      outputs: record.outputs,
      overrides: record.overrides
    })
  }

  /** Keep the record in step with what the operator last asked for. */
  private record(): void {
    if (!this.opts.remember) return
    const running = this.opts.engine.running()
    const tmp = this.runPath + '.tmp'
    try {
      if (running) {
        writeFileSync(tmp, JSON.stringify({ version: 1, ...running }), { mode: 0o600 })
        renameSync(tmp, this.runPath)
      } else rmSync(this.runPath, { force: true })
    } catch {
      // An old record could put back on air what was just taken off. No record is the safer failure.
      try {
        rmSync(this.runPath, { force: true })
      } catch {
        // Nothing more can be done from here.
      }
      console.error('Could not record what is running: it will not come back after a restart.')
    }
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
      const planId = this.opts.engine.planId
      const secrets = this.opts.secrets.all()
      // Include the pre-start checks (missing file, missing key, port in use), so the editor can show
      // what would block Start before the user presses it.
      const result = await this.opts.engine.reviewPlan(doc, secrets)
      const { diagnostics } = result
      return {
        planId,
        plan: result.plan,
        diagnostics,
        // Asked a second time only when Start is blocked: would it start with the outputs held?
        canPreview:
          !hasErrors(diagnostics) || !hasErrors(await this.opts.engine.preflight(doc, secrets, 'hold')),
        ...(result.diff ? { diff: result.diff } : {}),
        commands: this.opts.engine.describeCommands(result.plan)
      }
    },

    'engine.apply': async ({ doc, outputs, expectedPlanId }) => {
      const result = await this.opts.engine.apply(doc, this.opts.secrets.all(), {
        ...(outputs ? { outputs } : {}),
        ...(expectedPlanId ? { expectedPlanId } : {})
      })
      if (result.ok) this.record()
      return result
    },

    'engine.setRunning': async (change) => {
      const result = await this.opts.engine.setRunning(change, this.opts.secrets.all())
      if (result.ok) this.record()
      return result
    },

    'engine.rename': ({ names, expectedPlanId }) => {
      this.opts.engine.rename(names, expectedPlanId)
      if (this.opts.engine.running()) this.record()
      return null
    },

    'engine.stop': async ({ expectedPlanId }) => {
      await this.opts.engine.stop(expectedPlanId)
      this.record()
      return null
    },

    'engine.restartWorker': ({ id, expectedPlanId }) => this.opts.engine.restartWorker(id, expectedPlanId),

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

    'ingest.address': ({ nodeId }) => this.opts.engine.activeIngestAddress(nodeId, lanAddress),

    'listener.address': ({ nodeId }) => this.opts.engine.activeListenerAddress(nodeId, lanAddress),

    'ffmpeg.status': () => this.ffmpegStatus(),

    'ffmpeg.install': async () => {
      if (!this.install) {
        this.install = { phase: 'downloading', received: 0 }
        this.installError = null
        void this.runInstall()
      }
      return this.ffmpegStatus()
    },

    'devices.list': () => this.opts.engine.listDevices(),

    'source.probe': ({ nodeId, type, config }) =>
      this.opts.engine.probeSource(type, config, this.opts.secrets.all(), nodeId)
  }

  private async ffmpegStatus(): Promise<FfmpegStatus> {
    const status = await this.opts.engine.ffmpegStatus()
    return {
      ...status,
      ...(this.install ? { install: this.install } : {}),
      ...(this.installError ? { error: this.installError } : {})
    }
  }

  private async runInstall(): Promise<void> {
    // What is there now does not change until the end, so it is looked at once and not per report.
    const before = await this.opts.engine.ffmpegStatus()
    let told = 0
    try {
      await this.opts.engine.installFfmpeg((install) => {
        this.install = install
        const now = Date.now()
        if (install.phase === 'downloading' && now - told < 250) return
        told = now
        this.emit({ type: 'ffmpeg', status: { ...before, install } })
      })
    } catch (err) {
      this.installError = err instanceof InstallError ? err.message : 'FFmpeg could not be installed.'
    }
    this.install = null
    this.emit({ type: 'ffmpeg', status: await this.ffmpegStatus() })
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
