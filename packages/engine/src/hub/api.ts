/** Live state of one hub path, from the control API. */
export interface HubPathState {
  name: string
  /** A real publisher is attached. (`ready` is not enough: an always-available path is "ready" on its fallback.) */
  online: boolean
  /** Readers can connect: either online, or always-available. */
  available: boolean
  bytesReceived: number
  readers: number
  tracks: string[]
}

export class HubApiError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
  }
}

/** Minimal client for the MediaMTX control API (v3). Loopback only, authenticated. */
export class HubApi {
  private readonly base: string
  private readonly auth: string

  constructor(
    port: number,
    user: string,
    pass: string,
    private readonly timeoutMs = 2000
  ) {
    this.base = `http://127.0.0.1:${port}`
    this.auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64')
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response
    try {
      res = await fetch(this.base + path, {
        method,
        headers: {
          Authorization: this.auth,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    } catch (err) {
      throw new HubApiError(`hub API unreachable: ${err instanceof Error ? err.message : String(err)}`)
    }
    const text = await res.text()
    if (!res.ok)
      throw new HubApiError(`hub API ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`, res.status)
    try {
      return JSON.parse(text) as unknown
    } catch {
      return undefined
    }
  }

  async listPaths(): Promise<HubPathState[]> {
    const data = (await this.request('GET', '/v3/paths/list?itemsPerPage=1000')) as
      { items?: Record<string, unknown>[] } | undefined
    if (!Array.isArray(data?.items)) throw new HubApiError('No path list in hub response')
    return data.items.map((item) => ({
      name: String(item.name),
      online: item.online === true,
      available: item.available === true || item.ready === true,
      bytesReceived: typeof item.bytesReceived === 'number' ? item.bytesReceived : 0,
      readers: Array.isArray(item.readers) ? item.readers.length : 0,
      tracks: Array.isArray(item.tracks) ? item.tracks.map(String) : []
    }))
  }

  async addPath(name: string, conf: Record<string, unknown>): Promise<void> {
    await this.request('POST', `/v3/config/paths/add/${name}`, conf)
  }

  /** Replaces the whole path config (unlike PATCH, settings left out go back to their defaults). */
  async replacePath(name: string, conf: Record<string, unknown>): Promise<void> {
    await this.request('POST', `/v3/config/paths/replace/${name}`, conf)
  }

  async deletePath(name: string): Promise<void> {
    await this.request('DELETE', `/v3/config/paths/delete/${name}`)
  }

  async patchGlobal(conf: Record<string, unknown>): Promise<void> {
    await this.request('PATCH', '/v3/config/global/patch', conf)
  }
}
