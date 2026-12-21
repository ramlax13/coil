import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { compile } from './compiler/compile'
import { doc } from './compiler/testing'
import { checkFiles, fileMedia, fileProbeArgs, filesUnchanged } from './file-media'
import { displayArgv } from './plan/resolve'

const video = { codec_type: 'video', width: 640, height: 360 }
const audio = (language: string) => ({ codec_type: 'audio', tags: { LANGUAGE: language } })
const data = JSON.stringify({
  format: { format_name: 'mpegts' },
  streams: [video, audio('ENG'), audio('spa'), audio('eng')]
})
const pipeline = (path: string, config: Record<string, unknown> = {}) =>
  doc(
    [
      { id: 'file', type: 'input.file', config: { path, ...config } },
      { id: 'send', type: 'output.rtmp', config: { url: 'rtmp://localhost/live/program' } }
    ],
    ['file>send']
  )

describe('preparing a recording before it replaces a live feed', () => {
  const file = '/media/recording.dat'
  const prepare = (config: Record<string, unknown>, header = data) =>
    compile(pipeline(file, config), { files: new Map([[file, fileMedia(header)!]]) })
  const silent = JSON.stringify({ streams: [video] })
  it('distinguishes a real picture from cover art, audio only and a video with no dimensions', () => {
    for (const streams of [
      [{ ...video, disposition: { attached_pic: 1 } }, audio('eng')],
      [audio('eng')],
      [{ codec_type: 'video' }]
    ])
      expect(fileMedia(JSON.stringify({ streams }))).toBeUndefined()
  })
  it('maps each language to exactly one stream and keeps transport packets on the SRT hop', () => {
    expect(prepare({ audioTracks: 'eng' }).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'file.ambiguousTrack' })
    )
    expect(prepare({ audioTracks: '4' }).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'file.missingTrack' })
    )
    const source = prepare({ audioTracks: 'spa, 3' }).workers.find((w) => w.id === 'source:file')!
    expect(displayArgv(source.argv).join(' ')).toContain('-map 0:a:1 -map 0:a:2 -c copy -f mpegts srt://')
    expect(source.needs).toContain('protocol:srt')
  })
  it('requires explicit silence and never substitutes it for a chosen track', () => {
    expect(prepare({}, silent).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'file.noAudio', severity: 'error' })
    )
    expect(prepare({ allowSilentVideo: true, audioTracks: 'spa' }, silent).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'file.missingTrack' })
    )
    const source = prepare({ allowSilentVideo: true }, silent).workers[0]!
    expect(source.argv).toContain('anullsrc=r=48000:cl=stereo')
    expect(source.argv).toContain('-shortest')
    expect(prepare({ allowSilentVideo: true }).workers[0]!.argv).not.toContain('-shortest')
  })
  it('probes only active local files, reuses an unchanged header and discards stale or changing results', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coil-header-'))
    try {
      const path = join(dir, 'input.dat')
      writeFileSync(path, 'one')
      const graph = pipeline(path)
      graph.nodes.push({
        id: 'unconnected',
        position: { x: 0, y: 0 },
        type: 'input.file',
        config: { path: join(dir, 'other.dat') }
      })
      writeFileSync(join(dir, 'other.dat'), 'other')
      const plan = compile(graph)
      const probe = vi.fn().mockResolvedValue(data)
      const first = await checkFiles(graph, plan, new Map(), probe)
      expect(probe).toHaveBeenCalledTimes(1)
      expect(probe).toHaveBeenCalledWith(fileProbeArgs(path))
      expect(fileProbeArgs(path)).toContain('file')
      expect(first.files.size).toBe(1)
      expect(await filesUnchanged(first.files)).toBe(true)
      expect((await checkFiles(graph, plan, first.files, probe)).files).toEqual(first.files)
      expect(probe).toHaveBeenCalledTimes(1)
      writeFileSync(path, 'replaced')
      expect(await filesUnchanged(first.files)).toBe(false)
      const changed = await checkFiles(graph, plan, first.files, () => {
        writeFileSync(path, 'changed again')
        return Promise.resolve(data)
      })
      expect(changed.files.size).toBe(0)
      expect(changed.diagnostics[0]?.code).toBe('file.changing')
      const failed = await checkFiles(graph, plan, first.files, () =>
        Promise.reject(new Error('private content'))
      )
      expect(failed.diagnostics[0]?.code).toBe('file.unreadable')
      expect(JSON.stringify(failed)).not.toContain('private content')
      expect(first.files.size).toBe(1)
      rmSync(path)
      expect(await filesUnchanged(first.files)).toBe(false)
      const absent = await checkFiles(graph, plan, first.files, probe)
      expect(absent.diagnostics.map((d) => d.code)).toEqual(['preflight.fileMissing'])
      expect(probe).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
