import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { encodePreviewMessage, HostRequestSchema } from '@coil/schema'
import type { HostEvent, PreviewMessage } from '@coil/schema'
import { HostError } from './service'
import type { HostService } from './service'

export interface HostServerOptions {
  host: HostService
  /** Loopback port to listen on. 0 picks a free one. */
  port?: number
  /** Access token clients must present. Generated if omitted. */
  token?: string
  /** Built UI to serve at `/`. */
  staticDir?: string
  /** Extra browser origins allowed to call the API (a dev server). The server's own origin is always allowed. */
  allowedOrigins?: string[]
}

export interface HostServer {
  port: number
  token: string
  /** Address to open in a browser. The token rides in the fragment, which is never sent to any server or log. */
  url: string
  close(): Promise<void>
}

const MAX_BODY_BYTES = 1024 * 1024
const HEARTBEAT_MS = 3000

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json'
}

// No remote origins at all: scripts, styles and connections are same-origin only. Inline *styles* are
// allowed because the canvas library positions nodes with style attributes; inline scripts are not.
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const sameToken = (a: string, b: string): boolean => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(text)
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Serves the host API, and optionally the built UI, on loopback HTTP.
 *
 * This endpoint can start processes and holds stream keys, so it is locked
 * down against the ways a local web server usually gets abused:
 * - It binds 127.0.0.1 only. Other machines cannot reach it.
 * - It checks the Host header, so a hostile site cannot reach it by pointing
 *   its own DNS name at 127.0.0.1 (DNS rebinding).
 * - It checks the Origin header, so a page on another site cannot call it
 *   from the user's browser.
 * - It requires a bearer token, so another local user or program cannot call
 *   it without having been given the address.
 */
export function startHostServer(opts: HostServerOptions): Promise<HostServer> {
  const token = opts.token ?? randomBytes(24).toString('base64url')
  const staticRoot = opts.staticDir ? resolve(opts.staticDir) : undefined
  const streams = new Set<ServerResponse>()
  let port = 0

  const validHost = (req: IncomingMessage): boolean => {
    const host = req.headers.host
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`
  }
  const validOrigin = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin
    if (origin === undefined) return true // Not a cross-site browser request. The token still applies.
    return (
      origin === `http://127.0.0.1:${port}` ||
      origin === `http://localhost:${port}` ||
      (opts.allowedOrigins ?? []).includes(origin)
    )
  }
  const authorized = (req: IncomingMessage): boolean => {
    const header = req.headers.authorization ?? ''
    return header.startsWith('Bearer ') && sameToken(header.slice(7), token)
  }

  const rpc = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let request
    try {
      request = HostRequestSchema.parse(JSON.parse(await readBody(req)))
    } catch {
      return send(res, 400, { ok: false, error: 'Malformed request' })
    }
    try {
      send(res, 200, { ok: true, result: await opts.host.call(request.method, request.params) })
    } catch (err) {
      if (err instanceof HostError)
        return send(res, err.code === 'unknown-method' ? 404 : 400, { ok: false, error: err.message })
      // Internal detail stays in the server's own log; the client gets a generic message.
      // An Error object can include a complete process command or a failed request with secrets.
      console.error(`host call ${request.method} failed`)
      send(res, 500, { ok: false, error: 'Internal error' })
    }
  }

  const events = (res: ServerResponse): void => {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no'
    })
    const write = (event: HostEvent | { type: 'ping' }) => {
      if (res.destroyed || res.writableEnded) return
      // A suspended renderer must never make the engine queue an entire show's telemetry.
      // Force a reconnect and a fresh state.get instead of accumulating unbounded history.
      if (res.writableLength >= 512 * 1024) {
        res.destroy()
        return
      }
      res.write(JSON.stringify(event) + '\n')
    }
    streams.add(res)
    const unsubscribe = opts.host.on(write)
    const heartbeat = setInterval(() => write({ type: 'ping' }), HEARTBEAT_MS)
    res.on('close', () => {
      clearInterval(heartbeat)
      unsubscribe()
      streams.delete(res)
    })
    write({ type: 'ping' })
  }

  /**
   * A live preview of one block, as one long response: framed binary messages (see
   * `encodePreviewMessage`). The preview lasts exactly as long as the connection, so a closed tab
   * or a dropped link can never leave a monitor running.
   */
  const preview = (req: IncomingMessage, res: ServerResponse): void => {
    const nodeId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('node')
    let waitingForDrain = false
    // The first status arrives while the preview is being opened, before we know the request is
    // good enough to answer 200. Hold what comes until the headers are out.
    let early: PreviewMessage[] | null = []
    const write = (message: PreviewMessage) => {
      if (early) return void early.push(message)
      // A viewer that cannot keep up gets fewer pictures and readings, never a growing backlog.
      // Status changes are few and must not be lost.
      if (waitingForDrain && message.type !== 'status') return
      if (!res.write(encodePreviewMessage(message))) {
        waitingForDrain = true
        res.once('drain', () => (waitingForDrain = false))
      }
    }
    let close: () => void
    try {
      close = opts.host.openPreview(nodeId, {
        frame: (jpeg) => write({ type: 'frame', jpeg }),
        levels: (levels) => write({ type: 'levels', levels }),
        status: (status) => write({ type: 'status', status })
      })
    } catch (err) {
      return send(res, 400, { ok: false, error: err instanceof HostError ? err.message : 'Bad request' })
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no'
    })
    const held = early
    early = null
    for (const message of held) write(message)
    streams.add(res)
    res.on('close', () => {
      close()
      streams.delete(res)
    })
  }

  const serveStatic = (urlPath: string, res: ServerResponse): void => {
    if (!staticRoot) {
      res
        .writeHead(404, { 'Content-Type': 'text/plain' })
        .end('The UI has not been built. Run: npm run build')
      return
    }
    let relative: string
    try {
      relative = decodeURIComponent(urlPath)
    } catch {
      res.writeHead(400).end()
      return
    }
    if (relative.includes('\0')) {
      res.writeHead(400).end()
      return
    }
    // Resolve, then require the result to still be inside the root. The MVP's preview server joined the
    // URL straight onto a directory and served `/../anything`.
    const target = resolve(join(staticRoot, normalize(relative)))
    const inside = target === staticRoot || target.startsWith(staticRoot + sep)
    let file = inside ? target : ''
    try {
      if (file && statSync(file).isDirectory()) file = join(file, 'index.html')
      if (!file || !statSync(file).isFile()) throw new Error('not a file')
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found')
      return
    }
    const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-cache'
    })
    const stream = createReadStream(file)
    // The asset can be replaced during a rebuild, after the successful stat.
    stream.on('error', () => res.destroy())
    res.once('close', () => stream.destroy())
    stream.pipe(res)
  }

  const server = createServer((req, res) => {
    if (!validHost(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Forbidden')
      return
    }
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    const isApi = path === '/rpc' || path === '/events' || path === '/preview'
    if (!isApi) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end()
        return
      }
      serveStatic(path, res)
      return
    }
    if (!validOrigin(req)) return send(res, 403, { ok: false, error: 'Forbidden origin' })
    if (!authorized(req)) return send(res, 401, { ok: false, error: 'Missing or wrong access token' })
    if (path === '/rpc' && req.method === 'POST') return void rpc(req, res)
    if (path === '/events' && req.method === 'GET') return events(res)
    if (path === '/preview' && req.method === 'GET') return preview(req, res)
    send(res, 405, { ok: false, error: 'Method not allowed' })
  })

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      const address = server.address()
      port = typeof address === 'object' && address ? address.port : 0
      resolvePromise({
        port,
        token,
        url: `http://127.0.0.1:${port}/#token=${token}`,
        close: () =>
          new Promise((done) => {
            for (const stream of streams) stream.end()
            server.close(() => done())
            server.closeAllConnections()
          })
      })
    })
  })
}
