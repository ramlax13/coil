import { describe, expect, it } from 'vitest'
import type { Arg } from '@coil/schema'
import { displayArgv, hubUrl, Redactor, resolveArgv } from './resolve'
import type { HubEndpoints } from './resolve'

const hub: HubEndpoints = { ports: { rtsp: 5001, rtmp: 5002, srt: 5003 }, user: 'engine', pass: 'c0ffee1234' }

const argv: Arg[] = [
  '-i',
  [{ hub: { path: 'stage/enc', proto: 'rtmp', mode: 'read' } }],
  '-c',
  'copy',
  ['rtmp://live.example.com/app/', { secret: 'twitch' }]
]

describe('hubUrl', () => {
  it('builds loopback URLs with the internal credential for each protocol', () => {
    expect(hubUrl(hub, 'src/a', 'rtsp', 'publish')).toBe('rtsp://engine:c0ffee1234@127.0.0.1:5001/src/a')
    expect(hubUrl(hub, 'stage/b', 'rtmp', 'read')).toBe(
      'rtmp://127.0.0.1:5002/stage/b?user=engine&pass=c0ffee1234'
    )
    expect(hubUrl(hub, 'stage/b', 'srt', 'read')).toBe(
      'srt://127.0.0.1:5003?streamid=read:stage/b:engine:c0ffee1234'
    )
  })
})

describe('resolveArgv', () => {
  it('fills in hub URLs and secrets, and returns a masked copy alongside', () => {
    const { argv: real, redacted } = resolveArgv(argv, { hub, secrets: { twitch: 'live_abc123' } })
    expect(real).toEqual([
      '-i',
      'rtmp://127.0.0.1:5002/stage/enc?user=engine&pass=c0ffee1234',
      '-c',
      'copy',
      'rtmp://live.example.com/app/live_abc123'
    ])
    expect(redacted).toEqual([
      '-i',
      'rtmp://127.0.0.1:5002/stage/enc?user=engine&pass=***',
      '-c',
      'copy',
      'rtmp://live.example.com/app/***'
    ])
    expect(redacted.join(' ')).not.toContain('live_abc123')
    expect(redacted.join(' ')).not.toContain('c0ffee1234')
  })

  it('refuses to build a command with a missing secret', () => {
    expect(() => resolveArgv(argv, { hub, secrets: {} })).toThrow(/twitch/)
  })
})

describe('displayArgv', () => {
  it('needs neither secrets nor a running hub', () => {
    expect(displayArgv(argv)).toEqual([
      '-i',
      'rtmp://<hub>/stage/enc',
      '-c',
      'copy',
      'rtmp://live.example.com/app/***'
    ])
  })
})

describe('Redactor', () => {
  it('masks secrets wherever they appear, such as URLs ffmpeg echoes in its errors', () => {
    const r = new Redactor()
    r.setSecrets(['live_abc123', 'c0ffee1234'])
    expect(r.redact('[rtmp @ 0x1] Cannot open rtmp://live.example.com/app/live_abc123: I/O error')).toBe(
      '[rtmp @ 0x1] Cannot open rtmp://live.example.com/app/***: I/O error'
    )
    expect(r.redact('pass=c0ffee1234&again=c0ffee1234')).toBe('pass=***&again=***')
  })

  it('masks the longer of two overlapping secrets first', () => {
    const r = new Redactor()
    r.setSecrets(['abcd', 'abcd-efgh'])
    expect(r.redact('key abcd-efgh')).toBe('key ***')
  })

  it('masks short credentials too, and ignores the empty string', () => {
    const r = new Redactor()
    r.setSecrets(['1', '', 'abc'])
    expect(r.redact('frame=1 fps=1 abc')).toBe('frame=*** fps=*** ***')
  })
})
