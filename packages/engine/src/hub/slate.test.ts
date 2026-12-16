import { describe, expect, it } from 'vitest'
import type { SlateSpec } from '@coil/schema'
import { compile } from '../compiler/compile'
import { doc } from '../compiler/testing'
import { slateArgs, slateFileName } from './slate'

const base: SlateSpec = { width: 1280, height: 720, fps: 30, sampleRate: 48000, videoCodec: 'h264' }
const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]

const slateOf = (config: Record<string, unknown>) =>
  compile(
    doc(
      [
        { id: 'bars', type: 'input.testPattern' },
        { id: 'enc', type: 'process.encode', config },
        { id: 'out', type: 'output.rtmp', config: { url: 'rtmp://live.example.com/app' } }
      ],
      ['bars>enc', 'enc>out']
    )
  ).hubPaths.find((p) => p.name === 'stage/enc')!.slate!

describe('the fallback slate', () => {
  it('is the standard card unless the encoder says otherwise, under the name it always had', () => {
    expect(slateOf({})).toEqual({ width: 1280, height: 720, fps: 30, sampleRate: 48000, videoCodec: 'h264' })
    expect(slateFileName(base)).toBe('slate-v2-h264-1280x720-30fps-48000hz.mp4')
    const card = slateArgs(base, 'out.mp4', true)
    expect(after(card, '-i')).toContain('drawtext=text=BE RIGHT BACK:expansion=none')
  })

  it("carries the user's own line, escaped like any text drawn on the picture", () => {
    const spec = slateOf({ slateText: "Back at 9:30, don't go" })
    expect(spec.text).toBe("Back at 9:30, don't go")
    const card = after(slateArgs(spec, 'out.mp4', true), '-i')!
    // Colons, commas and quotes would otherwise end the option, the filter or the string.
    expect(card).toContain("drawtext=text=Back at 9\\\\:30\\, don\\\\\\'t go:expansion=none")
    // A long line is drawn smaller rather than run off the frame.
    const long = slateArgs({ ...base, text: 'X'.repeat(60) }, 'out.mp4', true)
    const size = Number(/fontsize=(\d+)/.exec(after(long, '-i')!)![1])
    expect(size).toBeLessThan(72)
    expect(size * 0.6 * 60).toBeLessThanOrEqual(1280)
  })

  it('shows a picture instead, fitted whole into the frame, when one is chosen', () => {
    const spec = slateOf({
      slateImage: 'C:\\art\\starting soon.png',
      slateText: 'ignored when a picture is set'
    })
    // Forward slashes, as everywhere in a plan, and no text.
    expect(spec).toMatchObject({ image: 'C:/art/starting soon.png' })
    expect(spec.text).toBeUndefined()
    const argv = slateArgs(spec, 'out.mp4', true)
    expect(argv.slice(argv.indexOf('-loop'), argv.indexOf('-loop') + 6)).toEqual([
      '-loop',
      '1',
      '-framerate',
      '30',
      '-i',
      'C:/art/starting soon.png'
    ])
    expect(after(argv, '-vf')).toBe(
      'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=0x1e293b,setsar=1'
    )
    expect(argv.join(' ')).not.toContain('drawtext')
  })

  it('gets a file of its own for each text or picture, so two encoders never share the wrong one', () => {
    const names = [
      slateFileName(base),
      slateFileName({ ...base, text: 'Starting soon' }),
      slateFileName({ ...base, text: 'Back shortly' }),
      slateFileName({ ...base, image: 'C:/art/a.png' }),
      slateFileName({ ...base, image: 'C:/art/b.png' })
    ]
    expect(new Set(names).size).toBe(names.length)
    expect(slateFileName({ ...base, text: 'Starting soon' })).toBe(names[1])
    for (const name of names.slice(1))
      expect(name).toMatch(/^slate-v2-h264-1280x720-30fps-48000hz-c[0-9a-f]{10}\.mp4$/)
  })

  it('still matches the stage exactly: codec, size, rate and number of audio tracks', () => {
    const argv = slateArgs(
      { ...base, videoCodec: 'hevc', fps: 59.94, audioTracks: 2, image: 'C:/a.png' },
      'o.mp4',
      true
    )
    expect(after(argv, '-framerate')).toBe('60000/1001')
    expect(after(argv, '-c:v')).toBe('libx265')
    expect(argv.filter((a) => a === '1:a:0')).toHaveLength(2)
  })

  it('can go out ahead of the show: outputs may start on it before the source has ever connected', () => {
    const stage = (config: Record<string, unknown>) =>
      compile(
        doc(
          [
            { id: 'obs', type: 'input.rtmpListen', config: { streamKey: { $secret: 'k' } } },
            { id: 'enc', type: 'process.encode', config },
            { id: 'out', type: 'output.rtmp', config: { url: 'rtmp://live.example.com/app' } }
          ],
          ['obs>enc', 'enc>out']
        )
      ).hubPaths.find((p) => p.name === 'stage/enc')!
    // Off by default: an output waits for the source, as it always did.
    expect(stage({}).preRoll).toBeUndefined()
    expect(stage({ slateBeforeStart: true }).preRoll).toBe(true)
    // Nothing about the slate itself or the encoder's command depends on it.
    expect(stage({ slateBeforeStart: true }).slate).toEqual(stage({}).slate)
  })
})
