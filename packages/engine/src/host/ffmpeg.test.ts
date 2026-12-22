import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FfmpegStatus, HostEvent } from '@coil/schema'
import type { Engine } from '../engine'
import { InstallError } from '../ffmpeg-install'
import { callHost, HostService, MemorySecretStore } from './service'

describe('installing FFmpeg through the host API', () => {
  let dir: string
  let host: HostService
  let events: HostEvent[]
  let status: FfmpegStatus
  const installFfmpeg = vi.fn<Engine['installFfmpeg']>()

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'coil-host-ffmpeg-'))
    status = { state: 'missing', minimum: 8, offer: { version: '9.1', bytes: 100 } }
    installFfmpeg.mockReset()
    const engine = { on: () => () => {}, ffmpegStatus: () => Promise.resolve(status), installFfmpeg }
    host = new HostService({
      engine: engine as unknown as Engine,
      secrets: new MemorySecretStore(),
      appDir: dir
    })
    events = []
    host.on((event) => events.push(event))
  })
  afterEach(() => {
    host.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers at once, reports progress, and ends with a usable FFmpeg', async () => {
    let finish = () => {}
    installFfmpeg.mockImplementation((onProgress) => {
      onProgress({ phase: 'downloading', received: 40 })
      return new Promise((resolve) => (finish = resolve))
    })
    expect((await callHost(host, 'ffmpeg.install', {})).install).toBeDefined()
    // A second press joins the install that is running.
    await callHost(host, 'ffmpeg.install', {})
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(installFfmpeg).toHaveBeenCalledTimes(1)
    expect((await callHost(host, 'ffmpeg.status', {})).install).toEqual({
      phase: 'downloading',
      received: 40
    })

    status = { state: 'ready', version: '9.1', minimum: 8 }
    finish()
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: 'ffmpeg', status }))
  })

  it('says why it failed, without internal detail, and can be tried again', async () => {
    installFfmpeg.mockRejectedValueOnce(new InstallError('The download ended early.'))
    await callHost(host, 'ffmpeg.install', {})
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toMatchObject({ status: { state: 'missing', error: 'The download ended early.' } })

    installFfmpeg.mockRejectedValueOnce(new Error('EPERM C:\\Users\\someone\\secret'))
    await callHost(host, 'ffmpeg.install', {})
    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events[1]).toMatchObject({ status: { error: 'FFmpeg could not be installed.' } })
  })

  it('passes nothing a caller sends on to the installer', async () => {
    installFfmpeg.mockResolvedValue()
    await host.call('ffmpeg.install', { url: 'https://evil.example/x.zip', version: '1' })
    await vi.waitFor(() => expect(installFfmpeg).toHaveBeenCalled())
    expect(installFfmpeg.mock.calls[0]).toEqual([expect.any(Function)])
  })
})
