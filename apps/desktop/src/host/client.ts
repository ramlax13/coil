import { PreviewDecoder } from '@coil/schema'
import type { HostEvent, HostMethod, HostParams, HostResult, PreviewSink } from '@coil/schema'

/**
 * How the editor talks to whatever owns the engine. The UI depends only on
 * this interface, so the HTTP client below can be swapped for an Electron IPC
 * client without touching a component.
 */
export interface HostClient {
  call<M extends HostMethod>(method: M, params: HostParams<M>): Promise<HostResult<M>>
  /** Stream host events. `onConnection` reports the link going up and down. Returns a stop function. */
  subscribe(onEvent: (event: HostEvent) => void, onConnection: (connected: boolean) => void): () => void
  /** Watch a block: pictures, audio levels and status go to `sink` until the returned function is called. */
  preview(nodeId: string, sink: PreviewSink): () => void
}

const TOKEN_KEY = 'coil-token'

/**
 * The access token arrives in the URL fragment (`#token=…`), which browsers
 * never send to a server. Move it into session storage and take it out of the
 * address bar, so it is not left in history or copied along with the URL.
 */
export function takeToken(): string {
  const fromBuild = import.meta.env.VITE_COIL_TOKEN as string | undefined
  if (fromBuild) return fromBuild
  const match = /[#&]token=([A-Za-z0-9_-]+)/.exec(window.location.hash)
  if (match?.[1]) {
    sessionStorage.setItem(TOKEN_KEY, match[1])
    history.replaceState(null, '', window.location.pathname + window.location.search)
  }
  return sessionStorage.getItem(TOKEN_KEY) ?? ''
}

/**
 * Opening the address again in a tab that already shows the editor only changes the fragment, so the
 * page is not reloaded and `takeToken` does not run. Catch that: store the token, clear the address
 * bar, and reload so the new token is the one in use.
 */
export function watchToken(): () => void {
  const onHashChange = () => {
    if (!/[#&]token=[A-Za-z0-9_-]+/.test(window.location.hash)) return
    takeToken()
    window.location.reload()
  }
  window.addEventListener('hashchange', onHashChange)
  return () => window.removeEventListener('hashchange', onHashChange)
}

export function createHttpClient(token: string): HostClient {
  const headers = { Authorization: `Bearer ${token}` }

  return {
    async call(method, params) {
      const res = await fetch('/rpc', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params })
      })
      const body = (await res.json()) as { ok: boolean; result?: unknown; error?: string }
      if (!body.ok) throw new Error(body.error ?? `Request failed (${res.status})`)
      return body.result as never
    },

    subscribe(onEvent, onConnection) {
      const abort = new AbortController()
      const run = async () => {
        while (!abort.signal.aborted) {
          // The server pings every 3 s even when idle. A half-open connection should never leave
          // the last green status on screen indefinitely. Reconnect and request a full snapshot.
          const attempt = new AbortController()
          const timeout = () => setTimeout(() => attempt.abort(), 10_000)
          let watchdog = timeout()
          try {
            const signal = AbortSignal.any([abort.signal, attempt.signal])
            const res = await fetch('/events', { headers, signal })
            if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`)
            onConnection(true)
            const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
            let buffer = ''
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              clearTimeout(watchdog)
              watchdog = timeout()
              buffer += value
              let newline
              while ((newline = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, newline)
                buffer = buffer.slice(newline + 1)
                if (!line) continue
                const event = JSON.parse(line) as HostEvent | { type: 'ping' }
                if (event.type !== 'ping') onEvent(event)
              }
            }
          } catch {
            // Fall through to the retry below.
          } finally {
            clearTimeout(watchdog)
            attempt.abort()
          }
          if (abort.signal.aborted) return
          onConnection(false)
          await new Promise((resolve) => setTimeout(resolve, 1000))
        }
      }
      void run()
      return () => abort.abort()
    },

    preview(nodeId, sink) {
      const abort = new AbortController()
      const run = async () => {
        while (!abort.signal.aborted) {
          try {
            const res = await fetch(`/preview?node=${encodeURIComponent(nodeId)}`, {
              headers,
              signal: abort.signal
            })
            if (!res.ok || !res.body) throw new Error(`preview: HTTP ${res.status}`)
            const decoder = new PreviewDecoder((message) => {
              if (abort.signal.aborted) return
              if (message.type === 'frame') sink.frame(message.jpeg)
              else if (message.type === 'levels') sink.levels(message.levels)
              else sink.status(message.status)
            })
            const reader = res.body.getReader()
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              decoder.push(value)
            }
          } catch {
            // Fall through to the retry below.
          }
          if (abort.signal.aborted) return
          sink.status({ state: 'idle', detail: 'Reconnecting…' })
          await new Promise((resolve) => setTimeout(resolve, 1000))
        }
      }
      void run()
      // Aborting closes the connection, and the host stops the monitor when the connection closes.
      return () => abort.abort()
    }
  }
}
