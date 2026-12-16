import { describe, expect, it } from 'vitest'
import { captureInput, getBlock, screenInput } from '@coil/blocks'
import { compile } from './compiler/compile'
import { doc } from './compiler/testing'
import type { NodeInput } from './compiler/testing'
import { parseDshowDevices } from './devices'
import { displayArgv } from './plan/resolve'
import { parseDevices } from './preflight'

describe('finding capture devices', () => {
  // The shape of what ffmpeg prints on Windows; the names are invented.
  const log = [
    '[dshow @ 000001] "Integrated Webcam" (video)',
    '[dshow @ 000001]   Alternative name "@device_pnp_\\\\?\\usb#vid_0000&pid_0000#0001#{65e8773d}\\global"',
    '[dshow @ 000001] "Some Virtual Camera" (none)',
    '[dshow @ 000001]   Alternative name "@device_sw_{860BB310-5D01-11D0-BD3B-00A0C911CE86}\\{A3FCE0F5}"',
    '[dshow @ 000001] "Microphone (USB Audio Device)" (audio)',
    '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{A016DE62}"',
    '[dshow @ 000001] "Line In (Capture Card)" (audio)',
    'Error opening input file dummy.'
  ].join('\r\n')

  it('reads names and kinds, and skips the alternative names under them', () => {
    expect(parseDshowDevices(log)).toEqual({
      // A device whose kind ffmpeg could not tell may be either, so it is offered as both.
      video: ['Integrated Webcam', 'Some Virtual Camera'],
      audio: ['Some Virtual Camera', 'Microphone (USB Audio Device)', 'Line In (Capture Card)']
    })
    expect(parseDshowDevices('')).toEqual({ video: [], audio: [] })
  })

  it('knows which capture methods an ffmpeg build can read from', () => {
    const found = parseDevices(
      [
        'Devices:',
        ' D. = Demuxing supported',
        ' .E = Muxing supported',
        ' ---',
        ' D  dshow           DirectShow capture',
        ' D  gdigrab         GDI API Windows frame grabber',
        ' D  lavfi           Libavfilter virtual input device',
        '  E sdl,sdl2        SDL2 output device',
        ' DE fbdev           Linux framebuffer'
      ].join('\n')
    )
    expect([...found].sort()).toEqual(['dshow', 'fbdev', 'gdigrab', 'lavfi'])
  })
})

const out: NodeInput = { id: 'out', type: 'output.rtmp', config: { url: 'rtmp://live.example.com/app' } }
const argvOf = (node: NodeInput) => {
  const plan = compile(doc([node, out], [`${node.id}>out`]))
  const worker = plan.workers.find((w) => w.id === `source:${node.id}`)
  return { plan, worker, argv: worker ? displayArgv(worker.argv) : [] }
}
const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]
const errors = (plan: ReturnType<typeof compile>) =>
  plan.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code}:${d.field}`)

describe('the camera / capture device input', () => {
  const cam = (config: Record<string, unknown>): NodeInput => ({ id: 'cam', type: 'input.capture', config })

  it('opens picture and sound as one device, so they share a clock, and encodes them for the hub', () => {
    const { argv, worker } = argvOf(
      cam({ video: 'Integrated Webcam', audio: 'Microphone (USB Audio Device)' })
    )
    expect(argv.slice(0, 6)).toEqual([
      '-f',
      'dshow',
      '-rtbufsize',
      '256M',
      '-i',
      'video=Integrated Webcam:audio=Microphone (USB Audio Device)'
    ])
    expect(argv).not.toContain('-map')
    expect(after(argv, '-c:v')).toBe('libx264')
    // No B-frames and a keyframe every two seconds whatever rate the device runs at.
    expect(after(argv, '-bf')).toBe('0')
    expect(after(argv, '-force_key_frames')).toBe('expr:gte(t,n_forced*2)')
    expect(argv.join(' ')).toContain('-f rtsp -rtsp_transport tcp rtsp://<hub>/src/cam')
    expect(worker!.needs).toEqual(['device:dshow', 'encoder:libx264', 'encoder:aac'])
  })

  it('sends silence when no audio input is chosen: every stream in the hub has sound', () => {
    const { argv } = argvOf(cam({ video: 'Integrated Webcam' }))
    expect(after(argv, '-i')).toBe('video=Integrated Webcam')
    expect(argv).toContain('anullsrc=r=48000:cl=stereo')
    expect(argv.filter((a, i) => argv[i - 1] === '-map')).toEqual(['0:v:0', '1:a:0'])
  })

  it('asks the device for a size and rate only when told to', () => {
    const auto = argvOf(cam({ video: 'Capture Card' })).argv
    expect(auto).not.toContain('-video_size')
    expect(auto).not.toContain('-framerate')
    const set = argvOf(cam({ video: 'Capture Card', size: '1920x1080', fps: 60 })).argv
    expect(after(set, '-video_size')).toBe('1920x1080')
    expect(after(set, '-framerate')).toBe('60')
    // Device options come before the device they apply to.
    expect(set.indexOf('-video_size')).toBeLessThan(set.indexOf('-i'))
  })

  it('refuses a name that would be read as more than a name', () => {
    // A colon ends the name inside "video=…:audio=…"; a quote would be taken literally.
    expect(errors(argvOf(cam({ video: 'Cam:audio=Other' })).plan)).toEqual(['config.invalid:video'])
    expect(errors(argvOf(cam({ video: 'Cam "HD"' })).plan)).toEqual(['config.invalid:video'])
    expect(errors(argvOf(cam({})).plan)).toEqual(['config.invalid:video'])
    expect(captureInput.config.safeParse({ video: '  USB Camera (046d:0825)  ' }).success).toBe(false)
  })
})

describe('the screen capture input', () => {
  const screen = (config: Record<string, unknown> = {}): NodeInput => ({
    id: 'scr',
    type: 'input.screen',
    config
  })

  it('grabs the whole screen by default, shrunk to 1080 lines at most and made even', () => {
    const { argv, worker } = argvOf(screen())
    expect(argv.slice(0, 8)).toEqual([
      '-f',
      'gdigrab',
      '-framerate',
      '30',
      '-draw_mouse',
      '1',
      '-i',
      'desktop'
    ])
    expect(after(argv, '-vf')).toBe(
      "setpts=PTS-STARTPTS,scale='if(gt(ih,1080),-2,iw)':'min(ih,1080)',crop=trunc(iw/2)*2:trunc(ih/2)*2"
    )
    // Silence beside it, paced, and both set to start from zero so they can share a stream.
    expect(argv).toContain('anullsrc=r=48000:cl=stereo')
    expect(after(argv, '-af')).toBe('asetpts=PTS-STARTPTS')
    expect(argv.filter((a, i) => argv[i - 1] === '-map')).toEqual(['0:v:0', '1:a:0'])
    expect(worker!.needs).toEqual(['device:gdigrab', 'encoder:libx264', 'encoder:aac'])
  })

  it('grabs an area when given one, and says so when given half of one', () => {
    const { argv, plan } = argvOf(
      screen({ left: 1920, top: 0, width: 1280, height: 720, fps: 60, cursor: false })
    )
    expect(after(argv, '-offset_x')).toBe('1920')
    expect(after(argv, '-offset_y')).toBe('0')
    expect(after(argv, '-video_size')).toBe('1280x720')
    expect(after(argv, '-framerate')).toBe('60')
    expect(after(argv, '-draw_mouse')).toBe('0')
    expect(plan.diagnostics.filter((d) => d.code === 'screen.areaIncomplete')).toEqual([])

    const half = argvOf(screen({ width: 1280 }))
    expect(half.argv).not.toContain('-video_size')
    expect(half.plan.diagnostics.find((d) => d.code === 'screen.areaIncomplete')).toMatchObject({
      severity: 'warning',
      field: 'height'
    })
  })

  it('grabs one window by its title, as a single argument whatever the title holds', () => {
    const { argv } = argvOf(
      screen({ windowTitle: 'Slides - Quarterly: Q3 "final"', width: 100, height: 100 })
    )
    expect(after(argv, '-i')).toBe('title=Slides - Quarterly: Q3 "final"')
    // A window has its own size: an area is not applied to it.
    expect(argv).not.toContain('-video_size')
  })

  it('takes sound from an audio input when one is chosen', () => {
    const { argv, worker } = argvOf(screen({ audio: 'Line In (Capture Card)' }))
    expect(argv.join(' ')).toContain('-f dshow -i audio=Line In (Capture Card)')
    expect(argv).not.toContain('anullsrc=r=48000:cl=stereo')
    expect(worker!.needs).toContain('device:dshow')
  })

  it('is listed with the inputs, and both capture blocks name their device fields for the editor', () => {
    expect(getBlock('input.screen')).toBe(screenInput)
    expect(getBlock('input.capture')?.category).toBe('input')
  })
})
