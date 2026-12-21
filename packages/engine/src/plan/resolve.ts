import type { Arg, ArgPart, HubProto, RunPlan, WorkerPlan } from '@coil/schema'

export const REDACTED = '***'

/** Where the hub is listening on this machine, and the credential internal workers use. */
export interface HubEndpoints {
  ports: Record<HubProto, number>
  user: string
  pass: string
}

/** URL an internal worker uses to read or publish a hub path. */
export function hubUrl(
  e: HubEndpoints,
  path: string,
  proto: HubProto,
  mode: 'read' | 'publish',
  pass: string = e.pass
): string {
  switch (proto) {
    case 'rtsp':
      return `rtsp://${e.user}:${pass}@127.0.0.1:${e.ports.rtsp}/${path}`
    case 'rtmp':
      return `rtmp://127.0.0.1:${e.ports.rtmp}/${path}?user=${e.user}&pass=${pass}`
    case 'srt':
      return `srt://127.0.0.1:${e.ports.srt}?streamid=${mode}:${path}:${e.user}:${pass}`
  }
}

export interface ResolveContext {
  hub: HubEndpoints
  secrets: Readonly<Record<string, string>>
  /**
   * Hub paths to read in place of the ones the command was compiled for: how a Backup switch points
   * a reader at its other source. Only reads are redirected; what a command publishes is its own.
   */
  redirect?: Readonly<Record<string, string>>
}

export interface ResolvedArgv {
  /** What is actually passed to the process. */
  argv: string[]
  /** The same command with every secret and credential masked. The only form that may be logged or shown. */
  redacted: string[]
}

/** Fill in hub URLs and secrets. Throws if a secret is missing; callers check with `missingSecrets` first. */
export function resolveArgv(args: readonly Arg[], ctx: ResolveContext): ResolvedArgv {
  const argv: string[] = []
  const redacted: string[] = []
  const part = (p: ArgPart): [string, string] => {
    if (typeof p === 'string') return [p, p]
    if ('secret' in p) {
      const value = ctx.secrets[p.secret]
      if (!Object.hasOwn(ctx.secrets, p.secret) || typeof value !== 'string' || !value)
        throw new Error(`Secret "${p.secret}" was not provided`)
      return [p.encode === 'uri' ? encodeURIComponent(value) : value, REDACTED]
    }
    const { proto, mode } = p.hub
    const path = (mode === 'read' ? ctx.redirect?.[p.hub.path] : undefined) ?? p.hub.path
    return [hubUrl(ctx.hub, path, proto, mode), hubUrl(ctx.hub, path, proto, mode, REDACTED)]
  }
  for (const arg of args) {
    if (typeof arg === 'string') {
      argv.push(arg)
      redacted.push(arg)
      continue
    }
    const parts = arg.map(part)
    argv.push(parts.map(([real]) => real).join(''))
    redacted.push(parts.map(([, masked]) => masked).join(''))
  }
  return { argv, redacted }
}

/**
 * A command line for display, needing neither secrets nor a running hub:
 * secrets are masked, and hub URLs are shown with their real ports when the
 * hub's endpoints are known and as `<hub>` otherwise.
 */
export function displayArgv(args: readonly Arg[], hub?: HubEndpoints): string[] {
  return args.map((arg) => {
    if (typeof arg === 'string') return arg
    return arg
      .map((p) => {
        if (typeof p === 'string') return p
        if ('secret' in p) return REDACTED
        const { path, proto, mode } = p.hub
        return hub ? hubUrl(hub, path, proto, mode, REDACTED) : `${proto}://<hub>/${path}`
      })
      .join('')
  })
}

/** Secret ids a worker's command line refers to. */
export function secretsUsedBy(worker: WorkerPlan): string[] {
  const ids = new Set<string>()
  for (const arg of [...worker.argv, ...(worker.backupArgv ?? [])]) {
    if (typeof arg === 'string') continue
    for (const p of arg) if (typeof p !== 'string' && 'secret' in p) ids.add(p.secret)
  }
  return [...ids].sort()
}

/** Every secret id a plan needs, with the blocks that need it. */
export function secretsUsedByPlan(plan: RunPlan): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const add = (id: string, nodeIds: string[]) => out.set(id, [...(out.get(id) ?? []), ...nodeIds])
  for (const w of plan.workers) for (const id of secretsUsedBy(w)) add(id, w.nodeIds)
  for (const p of plan.hubPaths) {
    if (p.ingest) add(p.ingest.key.$secret, [p.nodeId])
    for (const s of p.serve ?? []) add(s.key.$secret, [s.nodeId])
  }
  return out
}

/**
 * Masks known secret values wherever they turn up. ffmpeg echoes URLs in its
 * error messages, so masking the command line alone is not enough: every log
 * line goes through this too.
 */
export class Redactor {
  private values: string[] = []

  /** No minimum length. Even a short password must not appear in a log or error. */
  setSecrets(values: Iterable<string>): void {
    this.values = [...new Set(values)].filter((v) => v.length > 0).sort((a, b) => b.length - a.length)
  }

  setCredentials(values: string[]): void {
    this.setSecrets([...values, ...values.map((value) => encodeURIComponent(Buffer.from(value).toString()))])
  }

  redact(text: string): string {
    let out = text
    for (const v of this.values) {
      if (out.includes(v)) out = out.split(v).join(REDACTED)
    }
    return out
  }
}
