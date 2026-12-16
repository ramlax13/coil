import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { blocks, encodeBlock, fileInput, getBlock, rtmpOutput, srtCallerInput, srtOutput } from './index'

const accepts = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success

describe('block registry', () => {
  it('has unique types whose prefix matches their category', () => {
    const types = blocks.map((b) => b.type)
    expect(new Set(types).size).toBe(types.length)
    for (const b of blocks) expect(b.type.split('.')[0]).toBe(b.category)
    expect(getBlock('output.rtmp')).toBe(rtmpOutput)
    expect(getBlock('nope')).toBeUndefined()
  })

  it('can describe every config as JSON Schema, which the generated forms are built from', () => {
    for (const b of blocks) {
      const schema = z.toJSONSchema(b.config, { io: 'input' }) as { type?: string; properties?: object }
      expect(schema.type, b.type).toBe('object')
      expect(Object.keys(schema.properties ?? {}).length, b.type).toBeGreaterThan(0)
    }
  })
})

describe('config validation', () => {
  it('RTMP destination accepts only rtmp and rtmps URLs with nothing smuggled in', () => {
    const url = (u: string) => accepts(rtmpOutput.config, { url: u })
    expect(url('rtmp://live.twitch.tv/app')).toBe(true)
    expect(url('rtmps://a.rtmps.youtube.com:443/live2/')).toBe(true)
    expect(url('http://example.com/app')).toBe(false)
    expect(url('file:///etc/passwd')).toBe(false)
    expect(url('-f lavfi')).toBe(false)
    expect(url('rtmp://host/app?key=1')).toBe(false) // keys belong in the secret field
    expect(url('rtmp://host/app extra')).toBe(false)
    expect(url('')).toBe(false)
  })

  it('stream keys must be secret references, never inline strings', () => {
    expect(accepts(rtmpOutput.config, { url: 'rtmp://h/app', streamKey: { $secret: 'twitch' } })).toBe(true)
    expect(accepts(rtmpOutput.config, { url: 'rtmp://h/app', streamKey: 'live_abc123' })).toBe(false)
    expect(accepts(rtmpOutput.config, { url: 'rtmp://h/app', streamKey: { $secret: 'a', value: 'b' } })).toBe(
      false
    )
  })

  it('file paths must be absolute, so they can never be read as an option', () => {
    const path = (p: string) => accepts(fileInput.config, { path: p })
    expect(path('C:\\videos\\show.mp4')).toBe(true)
    expect(path('/home/me/show.mp4')).toBe(true)
    expect(path('\\\\nas\\share\\show.mp4')).toBe(true)
    expect(path('show.mp4')).toBe(false)
    expect(path('-i')).toBe(false)
    expect(path('')).toBe(false)
  })

  it('hosts cannot carry extra URL parts', () => {
    const host = (h: string) => accepts(srtOutput.config, { host: h, port: 9000 })
    expect(host('ingest.example.com')).toBe(true)
    expect(host('203.0.113.9')).toBe(true)
    expect(host('[2001:db8::1]')).toBe(true)
    expect(host('host:9000?passphrase=x')).toBe(false)
    expect(host('host/path')).toBe(false)
    expect(host('a b')).toBe(false)
    expect(accepts(srtCallerInput.config, { host: 'h', port: 70000 })).toBe(false)
  })

  it('encoder defaults are the live defaults the design specifies', () => {
    expect(encodeBlock.config.parse({})).toEqual({
      width: 1280,
      height: 720,
      fit: 'letterbox',
      fps: 30,
      frameRateConversion: 'drop',
      videoCodec: 'h264',
      hardware: 'software',
      videoBitrateKbps: 4500,
      preset: 'veryfast',
      keyframeIntervalSec: 2,
      audioBitrateKbps: 160,
      slateText: 'BE RIGHT BACK',
      slateBeforeStart: false
    })
  })

  it('encoder rejects dimensions x264 cannot encode', () => {
    expect(accepts(encodeBlock.config, { width: 1281 })).toBe(false)
    expect(accepts(encodeBlock.config, { height: 721 })).toBe(false)
    expect(accepts(encodeBlock.config, { fps: 31 })).toBe(false)
    expect(accepts(encodeBlock.config, { fps: 29.97 })).toBe(true) // broadcast rates are exact, see fpsRational
    expect(accepts(encodeBlock.config, { videoCodec: 'av1' })).toBe(false)
    expect(accepts(encodeBlock.config, { width: 1920, height: 1080, fps: 60 })).toBe(true)
  })
})

describe('presets', () => {
  it('produce valid config and never carry a secret', () => {
    for (const block of blocks) {
      for (const preset of block.ui.presets ?? []) {
        expect(JSON.stringify(preset.config), `${block.type} ${preset.label}`).not.toContain('$secret')
        // A preset fills in part of a form; what it does fill in must pass that field's validation.
        const result = block.config.safeParse(preset.config)
        const presetKeys = new Set(Object.keys(preset.config))
        const ownIssues = result.success
          ? []
          : result.error.issues.filter((i) => presetKeys.has(String(i.path[0])))
        expect(ownIssues, `${block.type} ${preset.label}`).toEqual([])
      }
    }
    expect(rtmpOutput.ui.presets?.map((p) => p.label)).toEqual(['Twitch', 'YouTube', 'Facebook'])
  })
})
