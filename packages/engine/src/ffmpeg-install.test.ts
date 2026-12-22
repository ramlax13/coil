import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canInstallFfmpeg, FFMPEG_BUILD, installFfmpeg } from './ffmpeg-install'
import type { FfmpegBuild, InstallOptions } from './ffmpeg-install'

/** Nothing here reaches the network: the download is a stand-in and the programs are text files. */
describe('installing FFmpeg', () => {
  let stateDir: string
  const body = Buffer.from('a stand-in for the archive')
  const build: FfmpegBuild = {
    version: '0.0',
    url: 'https://example.test/ffmpeg.zip',
    bytes: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
    folder: 'build'
  }
  const tools = () => join(stateDir, 'tools')
  const target = () => join(tools(), 'ffmpeg-0.0')

  const unpack = vi.fn((_archive: string, into: string) => {
    mkdirSync(join(into, 'build', 'bin'), { recursive: true })
    for (const name of ['ffmpeg.exe', 'ffprobe.exe']) writeFileSync(join(into, 'build', 'bin', name), name)
    return Promise.resolve()
  })
  const install = (reply: () => Response | Promise<Response>, more: Partial<InstallOptions> = {}) =>
    installFfmpeg({
      stateDir,
      build,
      signal: new AbortController().signal,
      fetch: () => Promise.resolve(reply()),
      extract: unpack,
      ...more
    })
  /** Sends some bytes, then nothing more until the request is dropped. */
  const hanging = (signal?: AbortSignal | null) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(4))
          signal?.addEventListener('abort', () => controller.error(new Error('dropped')))
        }
      })
    )

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'coil-ffmpeg-'))
    unpack.mockClear()
  })
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }))

  it('puts a verified build in place and reports how far it is', async () => {
    const onProgress = vi.fn()
    const path = await install(() => new Response(body), { onProgress })
    expect(path).toBe(join(target(), 'bin', 'ffmpeg.exe'))
    expect(existsSync(path)).toBe(true)
    expect(onProgress).toHaveBeenCalledWith({ phase: 'downloading', received: body.length })
    expect(onProgress).toHaveBeenLastCalledWith({ phase: 'unpacking', received: body.length })
    expect(readdirSync(tools())).toEqual(['ffmpeg-0.0'])
  })

  it('replaces an install that lost one of its programs', async () => {
    mkdirSync(join(target(), 'bin'), { recursive: true })
    writeFileSync(join(target(), 'bin', 'leftover.txt'), 'old')
    await install(() => new Response(body))
    expect(readdirSync(join(target(), 'bin')).sort()).toEqual(['ffmpeg.exe', 'ffprobe.exe'])
  })

  it.each([
    ['changed', Buffer.from(body).fill(120, 0, 1), /not the FFmpeg build Coil expects/],
    ['longer', Buffer.concat([body, body]), /not the FFmpeg build Coil expects/],
    ['cut short', body.subarray(0, 5), /ended early/]
  ])('never unpacks a file that was %s', async (_what, sent, message) => {
    await expect(install(() => new Response(new Uint8Array(sent)))).rejects.toThrow(message)
    expect(unpack).not.toHaveBeenCalled()
    expect(readdirSync(tools())).toEqual([])
  })

  it('says so when the download is refused or there is no network', async () => {
    await expect(install(() => new Response('gone', { status: 404 }))).rejects.toThrow(/HTTP 404/)
    await expect(install(() => Promise.reject(new TypeError('fetch failed')))).rejects.toThrow(
      /internet connection/
    )
  })

  it('gives up on a download that stops arriving', async () => {
    const run = install(() => new Response(), {
      stallMs: 50,
      fetch: (_url, init) => Promise.resolve(hanging(init?.signal))
    })
    await expect(run).rejects.toThrow(/stopped responding/)
    expect(readdirSync(tools())).toEqual([])
  })

  it('leaves nothing behind when Coil closes in the middle', async () => {
    const abort = new AbortController()
    const run = install(() => new Response(), {
      signal: abort.signal,
      onProgress: () => abort.abort(),
      fetch: (_url, init) => Promise.resolve(hanging(init?.signal))
    })
    await expect(run).rejects.toThrow()
    expect(readdirSync(tools())).toEqual([])
  })

  it('does not accept an archive without both programs', async () => {
    const run = install(() => new Response(body), { extract: () => Promise.resolve() })
    await expect(run).rejects.toThrow(/could not be unpacked/)
    expect(readdirSync(tools())).toEqual([])
  })

  it.runIf(process.platform === 'win32')("unpacks a real zip with Windows' own tar", async () => {
    const source = join(stateDir, 'source')
    mkdirSync(join(source, 'build', 'bin'), { recursive: true })
    for (const name of ['bin/ffmpeg.exe', 'bin/ffprobe.exe', 'bin/ffplay.exe', 'LICENSE', 'README.txt'])
      writeFileSync(join(source, 'build', name), name)
    const zip = join(stateDir, 'real.zip')
    const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    execFileSync(tar, ['-a', '-cf', zip, '-C', source, 'build'])
    const real = readFileSync(zip)
    const sha256 = createHash('sha256').update(real).digest('hex')
    await installFfmpeg({
      stateDir,
      build: { ...build, bytes: real.length, sha256 },
      signal: new AbortController().signal,
      fetch: () => Promise.resolve(new Response(real))
    })
    expect(readdirSync(target()).sort()).toEqual(['LICENSE', 'README.txt', 'bin'])
    expect(readdirSync(join(target(), 'bin')).sort()).toEqual(['ffmpeg.exe', 'ffprobe.exe'])
  })

  it('pins an https address and a whole checksum, on 64-bit Windows only', () => {
    expect(FFMPEG_BUILD.url).toMatch(/^https:\/\/github\.com\/GyanD\/codexffmpeg\/releases\/download\//)
    expect(FFMPEG_BUILD.url).toContain(FFMPEG_BUILD.folder)
    expect(FFMPEG_BUILD.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(canInstallFfmpeg('win32', 'x64')).toBe(true)
    expect(canInstallFfmpeg('linux', 'x64')).toBe(false)
  })
})
