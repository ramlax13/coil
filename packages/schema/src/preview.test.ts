import { describe, expect, it } from 'vitest'
import { encodePreviewMessage, PreviewDecoder } from './preview'
import type { PreviewMessage } from './preview'

describe('preview wire format', () => {
  const jpeg = Uint8Array.from({ length: 2000 }, (_, i) => i % 251)
  const messages: PreviewMessage[] = [
    { type: 'status', status: { state: 'starting', shows: 'enc' } },
    { type: 'frame', jpeg },
    {
      type: 'levels',
      levels: { momentary: -21.1, shortTerm: null, integrated: -20, range: 0.5, peaks: [-18, null] }
    },
    { type: 'frame', jpeg: new Uint8Array(0) },
    { type: 'status', status: { state: 'live' } }
  ]
  const stream = (() => {
    const parts = messages.map(encodePreviewMessage)
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
    let at = 0
    for (const p of parts) {
      out.set(p, at)
      at += p.length
    }
    return out
  })()

  it('round-trips pictures, levels and status however the bytes are chunked', () => {
    for (const step of [1, 3, 5, 100, 1500, stream.length]) {
      const got: PreviewMessage[] = []
      const decoder = new PreviewDecoder((m) => got.push(m))
      for (let i = 0; i < stream.length; i += step) decoder.push(stream.subarray(i, i + step))
      expect(got, `chunks of ${step}`).toEqual(messages)
    }
  })

  it('sends a picture as its own bytes, with five bytes of overhead', () => {
    expect(encodePreviewMessage({ type: 'frame', jpeg })).toHaveLength(jpeg.length + 5)
  })

  it('refuses a corrupt stream and readings of the wrong shape', () => {
    expect(() => new PreviewDecoder(() => {}).push(Uint8Array.from([9, 0, 0, 0, 1, 0]))).toThrow(/corrupt/)
    expect(() => new PreviewDecoder(() => {}).push(Uint8Array.from([1, 255, 255, 255, 255]))).toThrow(
      /corrupt/
    )
    const bad = new TextEncoder().encode(JSON.stringify({ type: 'levels', levels: { peaks: 'loud' } }))
    const framed = new Uint8Array(5 + bad.length)
    framed[0] = 2
    new DataView(framed.buffer).setUint32(1, bad.length)
    framed.set(bad, 5)
    expect(() => new PreviewDecoder(() => {}).push(framed)).toThrow()
  })
})
