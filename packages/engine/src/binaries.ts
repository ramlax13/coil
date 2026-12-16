import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** Find an executable on PATH, like `which`/`where`. Returns an absolute path. */
export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (isAbsolute(name)) return isFile(name) ? name : undefined
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of ['', ...exts]) {
      const candidate = join(dir, name + ext)
      if (isFile(candidate)) return resolve(candidate)
    }
  }
  return undefined
}

/** The mediamtx fetched by `npm run fetch-binaries`, looked for in `.binaries/` at or above `from`. */
export function findFetchedMediamtx(from: string): string | undefined {
  const exe = process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx'
  let dir = resolve(from)
  for (;;) {
    const base = join(dir, '.binaries', 'mediamtx')
    if (existsSync(base)) {
      // Newest pinned version first.
      const versions = readdirSync(base).sort().reverse()
      for (const v of versions) {
        const candidate = join(base, v, exe)
        if (isFile(candidate)) return candidate
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export interface BinaryPaths {
  ffmpeg?: string
  mediamtx?: string
}

/**
 * Locate the external programs the engine drives. Explicit options win, then
 * environment variables, then the usual places. Paths come back absolute:
 * the orphan reaper compares them against what the OS reports.
 */
export function resolveBinaries(
  explicit: BinaryPaths = {},
  env: NodeJS.ProcessEnv = process.env
): BinaryPaths {
  const here = dirname(fileURLToPath(import.meta.url))
  const out: BinaryPaths = {}
  const ffmpeg = which(explicit.ffmpeg ?? env.COIL_FFMPEG ?? 'ffmpeg', env)
  if (ffmpeg) out.ffmpeg = ffmpeg
  const named = explicit.mediamtx ?? env.COIL_MEDIAMTX
  const mediamtx = named
    ? which(named, env)
    : (findFetchedMediamtx(process.cwd()) ?? findFetchedMediamtx(here) ?? which('mediamtx', env))
  if (mediamtx) out.mediamtx = mediamtx
  return out
}

/**
 * Where the engine keeps its working files (pidfile, hub config, slates, logs).
 * Deliberately outside the project folder: these files are written constantly
 * and must not live under a sync client such as OneDrive.
 */
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.COIL_STATE_DIR) return resolve(env.COIL_STATE_DIR)
  if (process.platform === 'win32')
    return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'coil', 'engine')
  if (process.platform === 'darwin')
    return join(homedir(), 'Library', 'Application Support', 'coil', 'engine')
  return join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'coil', 'engine')
}
