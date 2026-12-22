import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { FfmpegInstall } from '@coil/schema'

/**
 * Installs one exact FFmpeg build, chosen here and nowhere else: no caller can supply an address, a
 * version or a path. The archive comes from the builder's own release page and nothing in it is
 * unpacked unless it is byte for byte the file whose checksum is below.
 */
export interface FfmpegBuild {
  version: string
  url: string
  bytes: number
  sha256: string
  /** The folder inside the archive. */
  folder: string
}

/**
 * The gyan.dev "essentials" build: x264, x265, SRT, drawtext and zscale at half the size of the full
 * one. To move to another version, take the checksum from the builder's site, compare it with the
 * digest GitHub shows for the same file, and run the integration suite with that build.
 */
export const FFMPEG_BUILD: FfmpegBuild = {
  version: '9.1',
  url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
  bytes: 119_467_219,
  sha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd',
  folder: 'ffmpeg-9.1-essentials_build'
}

export const canInstallFfmpeg = (platform = process.platform, arch = process.arch): boolean =>
  platform === 'win32' && arch === 'x64'

const installDir = (stateDir: string, build: FfmpegBuild): string =>
  join(stateDir, 'tools', `ffmpeg-${build.version}`)

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false

/** The FFmpeg a previous install left in this state folder, if both programs are there. */
export function installedFfmpeg(stateDir: string, build: FfmpegBuild = FFMPEG_BUILD): string | undefined {
  if (!canInstallFfmpeg()) return undefined
  const bin = join(installDir(stateDir, build), 'bin')
  const ffmpeg = join(bin, 'ffmpeg.exe')
  return isFile(ffmpeg) && isFile(join(bin, 'ffprobe.exe')) ? ffmpeg : undefined
}

/** A failure whose message is written for the user. */
export class InstallError extends Error {}

const run = (command: string, args: string[], signal: AbortSignal): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, timeout: 120_000, signal }, (err, stdout) =>
      err ? reject(new Error(err.message)) : resolve(stdout)
    )
  })

/** Windows' own tar reads zip files. By full path: another tar earlier on PATH may not. */
const extractWithTar = async (
  archive: string,
  into: string,
  members: string[],
  signal: AbortSignal
): Promise<void> => {
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  await run(tar, ['-xf', archive, '-C', into, ...members], signal)
}

export interface InstallOptions {
  stateDir: string
  signal: AbortSignal
  onProgress?: (progress: FfmpegInstall) => void
  /** Replaced in tests. */
  build?: FfmpegBuild
  fetch?: typeof fetch
  extract?: typeof extractWithTar
  /** Give up when nothing arrives for this long. */
  stallMs?: number
}

async function download(opts: InstallOptions, build: FfmpegBuild, archive: string): Promise<void> {
  const stalled = new AbortController()
  const signal = AbortSignal.any([opts.signal, stalled.signal])
  const watch = () => setTimeout(() => stalled.abort(), opts.stallMs ?? 30_000)
  let timer = watch()
  const file = await open(archive, 'wx')
  try {
    const res = await (opts.fetch ?? fetch)(build.url, { redirect: 'follow', signal })
    if (!res.ok || !res.body)
      throw new InstallError(`The FFmpeg download was refused (HTTP ${res.status}). Try again later.`)
    const hash = createHash('sha256')
    let received = 0
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer)
      timer = watch()
      received += chunk.length
      // Never let a wrong or endless reply fill the disk.
      if (received > build.bytes) break
      hash.update(chunk)
      await file.writeFile(chunk)
      opts.onProgress?.({ phase: 'downloading', received })
    }
    if (received < build.bytes)
      throw new InstallError('The FFmpeg download ended early. Check the connection and try again.')
    if (received > build.bytes || hash.digest('hex') !== build.sha256)
      throw new InstallError(
        'The downloaded file is not the FFmpeg build Coil expects, so it was deleted. Nothing was installed.'
      )
  } catch (err) {
    if (err instanceof InstallError || opts.signal.aborted) throw err
    if ((err as NodeJS.ErrnoException).code === 'ENOSPC')
      throw new InstallError('There is not enough disk space to install FFmpeg.')
    throw new InstallError(
      stalled.signal.aborted
        ? 'The FFmpeg download stopped responding. Check the connection and try again.'
        : 'FFmpeg could not be downloaded. Check the internet connection and try again.'
    )
  } finally {
    clearTimeout(timer)
    await file.close()
  }
}

/** Antivirus often holds a new program open for a moment, which makes the first rename fail. */
async function moveInto(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to)
    } catch (err) {
      if (attempt === 10) throw err
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt))
    }
  }
}

/**
 * Download, verify, unpack and put in place. Until the last step everything happens in a side folder
 * that is removed again, so an interrupted install leaves nothing that looks finished.
 */
export async function installFfmpeg(opts: InstallOptions): Promise<string> {
  const build = opts.build ?? FFMPEG_BUILD
  const target = installDir(opts.stateDir, build)
  const work = `${target}.partial`
  const clear = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  try {
    await clear(work)
    await mkdir(work, { recursive: true })
    const archive = join(work, 'download.zip')
    await download(opts, build, archive)
    opts.signal.throwIfAborted()
    opts.onProgress?.({ phase: 'unpacking', received: build.bytes })
    // The licence and the build's own notes stay with the programs.
    const members = ['bin/ffmpeg.exe', 'bin/ffprobe.exe', 'LICENSE', 'README.txt']
    await (opts.extract ?? extractWithTar)(
      archive,
      work,
      members.map((name) => `${build.folder}/${name}`),
      opts.signal
    )
    const unpacked = join(work, build.folder)
    for (const name of ['ffmpeg.exe', 'ffprobe.exe'])
      if (!isFile(join(unpacked, 'bin', name))) throw new Error(`${name} is not in the archive`)
    opts.signal.throwIfAborted()
    await clear(target)
    await moveInto(unpacked, target)
    return join(target, 'bin', 'ffmpeg.exe')
  } catch (err) {
    if (err instanceof InstallError || opts.signal.aborted) throw err
    throw new InstallError('FFmpeg was downloaded but could not be unpacked. Check disk space and try again.')
  } finally {
    await clear(work).catch(() => {})
  }
}
