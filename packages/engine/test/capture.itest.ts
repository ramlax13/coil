import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { callHost, HostService, MemorySecretStore } from '../src/index'
import type { Engine } from '../src/index'
import { binaries, explainOnFailure, newEngine, Platform, tempDir, waitFor } from './harness'

const FFMPEG = binaries.ffmpeg!

/** Can this session grab the screen at all? A build agent with no desktop cannot. */
const canGrab = await new Promise<boolean>((resolve) => {
  if (process.platform !== 'win32' || process.env.COIL_SKIP_SCREEN === '1') return resolve(false)
  execFile(
    FFMPEG,
    [
      ...['-hide_banner', '-loglevel', 'error', '-f', 'gdigrab', '-framerate', '5'],
      ...['-video_size', '64x64', '-i', 'desktop', '-frames:v', '1', '-f', 'null', '-']
    ],
    { windowsHide: true, timeout: 15_000 },
    (err) => resolve(!err)
  )
})

/**
 * Capture inputs against the real machine. The screen test grabs a small corner
 * of the screen and checks only that a stream of the right size arrives: nothing
 * is saved and no picture is looked at. Cameras and microphones are never opened
 * by a test; their commands are covered by unit tests.
 */
describe('capture inputs, end to end', () => {
  const tmp = tempDir('capture')
  let platform: Platform
  let engine: Engine
  let host: HostService

  beforeAll(async () => {
    platform = await Platform.start(tmp.dir)
    engine = newEngine(join(tmp.dir, 'state'))
    host = new HostService({ engine, secrets: new MemorySecretStore(), appDir: join(tmp.dir, 'app') })
  })
  afterAll(async () => {
    host.dispose()
    await engine.shutdown()
    await platform.down()
    tmp.cleanup()
  })

  it('lists capture devices, or says this system is not supported', async () => {
    const devices = await callHost(host, 'devices.list', {})
    expect(devices.supported).toBe(process.platform === 'win32')
    expect(Array.isArray(devices.video) && Array.isArray(devices.audio)).toBe(true)
    if (!devices.supported) expect(devices).toEqual({ supported: false, video: [], audio: [] })
  })

  it.skipIf(process.platform !== 'win32')(
    'refuses to start with a camera that is not connected, naming it',
    async () => {
      const diagnostics = await engine.preflight({
        schemaVersion: 1,
        id: 'it-capture-missing',
        nodes: [
          { id: 'cam', type: 'input.capture', config: { video: 'No Such Camera 4f9a1c' } },
          { id: 'out', type: 'output.rtmp', config: { url: platform.server() } }
        ],
        edges: [{ id: 'a', source: 'cam', target: 'out' }]
      })
      const missing = diagnostics.find((d) => d.code === 'preflight.deviceNotFound')
      expect(missing).toMatchObject({ severity: 'error', nodeId: 'cam', field: 'video' })
      expect(missing!.message).toContain('No Such Camera 4f9a1c')
    }
  )

  it.skipIf(!canGrab)(
    'sends an area of the screen as a stream of that size, with a sound track',
    async () => {
      const result = await engine.apply(
        {
          schemaVersion: 1,
          id: 'it-capture-screen',
          nodes: [
            {
              id: 'screen',
              type: 'input.screen',
              config: { left: 0, top: 0, width: 321, height: 181, fps: 10, videoBitrateKbps: 800 }
            },
            {
              id: 'out',
              type: 'output.rtmp',
              config: { url: platform.server(), streamKey: { $secret: 'key' } }
            }
          ],
          edges: [{ id: 'a', source: 'screen', target: 'out' }]
        },
        { key: 'screen' }
      )
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true)
      await explainOnFailure(
        engine,
        waitFor('the screen at the platform', () => platform.receiving('screen'), 60_000)
      )
      const info = await platform.probe('screen')
      // An odd-sized area is trimmed to even sides, which the encoder needs.
      expect(info.video).toEqual({ codec: 'h264', width: 320, height: 180 })
      expect(info.audio).toEqual({ codec: 'aac', sampleRate: 48000 })
      expect(engine.getSnapshot().nodes.screen?.state).toBe('running')
      await engine.stop()
    }
  )
})
