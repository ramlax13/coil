import { describe, expect, it } from 'vitest'
import { rtmpOutput } from '@coil/blocks'
import { useBackupDestination } from '../failover'
import { displayArgv, secretsUsedBy } from '../plan/resolve'
import { compile } from './compile'
import { doc } from './testing'

const pipeline = (output: Record<string, unknown>) =>
  compile(
    doc(
      [
        { id: 'bars', type: 'input.testPattern' },
        { id: 'enc', type: 'process.encode' },
        { id: 'out', type: 'output.rtmp', config: output }
      ],
      ['bars>enc', 'enc>out']
    )
  )
const out = (plan: ReturnType<typeof compile>) => plan.workers.find((w) => w.id === 'egress:out')!

describe('a backup destination', () => {
  const youtube = {
    url: 'rtmp://a.rtmp.youtube.com/live2',
    backupUrl: 'rtmp://b.rtmp.youtube.com/live2?backup=1',
    streamKey: { $secret: 'yt' }
  }

  it('is a second command for the same job, aimed at the backup server with the same key', () => {
    const worker = out(pipeline(youtube))
    const main = displayArgv(worker.argv)
    const backup = displayArgv(worker.backupArgv!)
    expect(main.at(-1)).toBe('rtmp://a.rtmp.youtube.com/live2/***')
    // The key follows the address, query and all: that is the form YouTube's backup ingest takes.
    expect(backup.at(-1)).toBe('rtmp://b.rtmp.youtube.com/live2?backup=1/***')
    expect(backup.slice(0, -1)).toEqual(main.slice(0, -1))
    expect(secretsUsedBy(worker)).toEqual(['yt'])
  })

  it('is absent unless a backup server is given, leaving the output exactly as it was', () => {
    const plain = out(pipeline({ url: youtube.url, streamKey: youtube.streamKey }))
    expect(plain.backupArgv).toBeUndefined()
    // Adding or changing one is a change to the output.
    expect(out(pipeline(youtube)).specHash).not.toBe(plain.specHash)
  })

  it('may carry a query, which the main address may not', () => {
    const parse = (config: Record<string, unknown>) => rtmpOutput.config.safeParse(config).success
    expect(parse({ url: 'rtmp://a.example.com/app', backupUrl: 'rtmp://b.example.com/app?backup=1' })).toBe(
      true
    )
    expect(parse({ url: 'rtmp://a.example.com/app?x=1' })).toBe(false)
    expect(parse({ url: 'rtmp://a.example.com/app', backupUrl: 'http://b.example.com/app' })).toBe(false)
    // The YouTube preset fills in both servers.
    const preset = rtmpOutput.ui.presets!.find((p) => p.label === 'YouTube')!
    expect(parse(preset.config)).toBe(true)
    expect(preset.config.backupUrl).toBe('rtmp://b.rtmp.youtube.com/live2?backup=1')
  })

  it('is tried after two failures in a row, and the main one again after two more', () => {
    const tried = Array.from({ length: 9 }, (_, failures) =>
      useBackupDestination(failures) ? 'backup' : 'main'
    )
    expect(tried).toEqual(['main', 'main', 'backup', 'backup', 'main', 'main', 'backup', 'backup', 'main'])
  })
})
