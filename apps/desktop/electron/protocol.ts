/**
 * Messages between the Electron main process and the engine process it starts.
 *
 * The engine runs in a utility process so that a crash or a blocked event loop
 * in the UI cannot touch a live stream, and the other way round. The two sides
 * exchange only what is below; the editor itself talks to the engine's host
 * server directly.
 */

export interface StartMessage {
  type: 'start'
  /** Working files of the engine: hub config, slates, logs, the registry of its child processes. */
  stateDir: string
  /** Where the autosaved pipeline is kept. */
  appDir: string
  /** The built editor, served to the window. */
  staticDir: string
  /** Keys decrypted by the main process. They live in the engine's memory from here on. */
  secrets: Record<string, string>
  /** Whether keys set from now on will be kept across restarts. */
  secretsPersist: boolean
  mediamtx?: string
}

export type ToEngine = StartMessage | { type: 'shutdown' }

export type FromEngine =
  /** The host server is listening. `url` carries the access token in its fragment. */
  | { type: 'ready'; url: string }
  /** Whether a pipeline is running, so the shell can warn before quitting. */
  | { type: 'status'; running: boolean }
  /** A key was entered or replaced in the editor: keep it. */
  | { type: 'secret-set'; id: string; value: string }
  | { type: 'secret-delete'; id: string }
  /** Everything the engine started has been stopped. */
  | { type: 'stopped' }
  | { type: 'fatal'; message: string }

export const isFromEngine = (data: unknown): data is FromEngine =>
  typeof data === 'object' && data !== null && typeof (data as { type?: unknown }).type === 'string'

/** What the window's preload script offers the editor. Nothing here can run a command or read a file. */
export interface ShellApi {
  /** Ask the user to choose a file or a folder. Resolves with its full path, or null if they cancel. */
  pick(kind: 'file' | 'directory', current?: string): Promise<string | null>
}
