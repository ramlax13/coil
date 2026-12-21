import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { contribution, labProfile, MAIN } from './contribution'
import { sleep, waitFor, worker } from './harness'
import { maxQuietMs } from './tone'

/**
 * Put a UDP hop on just the synthetic SRT output. Both ends are on loopback.
 * Delay both directions and discard selected large forward datagrams, without
 * parsing their contents or changing the host's network settings.
 */
class SrtHop {
  private readonly socket = createSocket('udp4')
  private readonly delayed = new Set<NodeJS.Timeout>()
  private listening = false
  mode: 'clear' | 'loss' | 'outage' = 'clear'
  eligible = 0
  dropped = 0
  bursts = 0
  blocked = 0
  errors = 0

  async listen(receiverPort: number) {
    const loopback = '127.0.0.1'
    const socket = this.socket
    let senderPort = 0
    let packets = 0
    socket.bind(0, loopback)
    await once(socket, 'listening')
    this.listening = true
    socket.on('error', () => {
      this.errors++
    })
    socket.on('message', (data, from) => {
      if (from.address !== loopback) return
      if (this.mode === 'outage') {
        this.blocked++
        return
      }
      const forward = from.port !== receiverPort
      if (forward) senderPort = from.port // a retried sender gets a fresh local port
      if (!senderPort) return
      const port = forward ? receiverPort : senderPort
      const deliver = () => socket.send(data, port, loopback)
      if (this.mode === 'clear') return deliver()

      if (forward && data.length >= 1000) {
        const n = ++this.eligible
        if (n % 500 === 0 || (n % 500 === 1 && n > 1) || n % 97 === 0) {
          if (n % 500 === 0) this.bursts++
          this.dropped++
          return
        }
      }
      if (this.delayed.size >= 1024) {
        this.errors++
        return
      }
      const timer = setTimeout(
        () => {
          this.delayed.delete(timer)
          if (this.mode !== 'outage') deliver()
        },
        10 + ((++packets * 7) % 9)
      )
      this.delayed.add(timer)
    })
    return socket.address().port
  }

  close() {
    for (const timer of this.delayed) clearTimeout(timer)
    if (this.listening) this.socket.close()
  }
}

it('survives SRT packet loss and isolates a complete destination outage from RTMP and UDP', async () => {
  const hop = new SrtHop()
  const profile = labProfile(process.env.COIL_TEST_PROFILE ?? '360p')
  const link = await contribution(2, 'srt', profile, false, (port) => hop.listen(port)).catch(
    (err: unknown) => {
      hop.close()
      throw err
    }
  )
  const { engine, platform, udp, pictures } = link
  const snapshot = () => engine.getSnapshot()
  const srt = () => worker(snapshot(), 'egress:srt')
  const status = () => snapshot().outputs?.find((o) => o.nodeId === 'srt')?.state
  try {
    await link.verify(MAIN)
    const baseline = snapshot()
    const initial = pictures.readings()
    const decoders = pictures.pids
    const uninterrupted = (id: keyof typeof initial) => {
      const seen = pictures.readings()[id]
      expect(seen.error, id).toBe('')
      expect(seen.closed, id).toBe(false)
      expect(seen.since, id).toBe(initial[id].since)
      expect(seen.audio.since, id).toBe(initial[id].audio.since)
      expect(seen.peakGapMs, id).toBeLessThan(2000)
      expect(seen.peakPulseGapMs, id).toBeLessThan(2000)
      expect(seen.audio.peakGapMs, id).toBeLessThan(2000)
      expect(seen.audio.peakQuietMs, id).toBeLessThanOrEqual(maxQuietMs)
    }

    hop.mode = 'loss'
    await sleep(10000)
    await link.verify(MAIN)
    const impaired = pictures.readings().srt
    console.log('SRT loss', {
      profile,
      eligible: hop.eligible,
      dropped: hop.dropped,
      bursts: hop.bursts,
      pictureGapMs: impaired.peakGapMs,
      audioWindowGapMs: impaired.audio.peakGapMs,
      peakQuietMs: impaired.audio.peakQuietMs
    })
    expect(hop.bursts).toBeGreaterThan(0)
    expect(hop.dropped).toBeGreaterThan(5)
    expect(srt().restarts).toBe(0)
    expect(status()).toBe('running')
    uninterrupted('srt')

    const cut = performance.now()
    hop.mode = 'outage'
    await waitFor('SRT retry indication', () => status() === 'retrying', 20000, 50)
    const retryMs = Math.round(performance.now() - cut)
    await waitFor('loss at the isolated receiver', async () => !(await platform.receiving('srt')))
    await sleep(Math.max(0, 15000 - (performance.now() - cut)))
    expect(hop.blocked).toBeGreaterThan(0)
    expect(await platform.receiving('srt')).toBe(false)
    expect(performance.now() - pictures.readings().srt.last).toBeGreaterThan(3000)
    for (const id of ['rtmp', 'udp'] as const) {
      expect(snapshot().outputs?.find((o) => o.nodeId === id)?.state).toBe('running')
      expect(performance.now() - pictures.readings()[id].last).toBeLessThan(1000)
    }

    const back = performance.now()
    hop.mode = 'clear'
    await waitFor('fresh SRT media', async () => (await platform.bytes('srt')) > 64000, 30000)
    const bytesMs = Math.round(performance.now() - back)
    await pictures.reconnectSrt()
    await link.verify(MAIN)
    const recovered = pictures.readings().srt
    console.log('SRT outage', {
      outageMs: Math.round(back - cut),
      retryMs,
      blocked: hop.blocked,
      restarts: srt().restarts,
      bytesMs,
      pictureMs: Math.round(recovered.since - back),
      toneMs: Math.round(recovered.audio.since - back),
      udpGapMs: udp.maxGapMs
    })
    expect(hop.errors).toBe(0)
    expect(srt().restarts).toBeGreaterThan(0)
    expect(status()).toBe('running')
    expect(pictures.pids[0]).toBe(decoders[0])
    expect(pictures.pids[2]).toBe(decoders[2])
    uninterrupted('rtmp')
    uninterrupted('udp')
    for (const w of baseline.workers) {
      if (w.id === 'egress:srt') continue
      const after = worker(snapshot(), w.id)
      expect(after.pid, w.id).toBe(w.pid)
      expect(after.restarts, w.id).toBe(w.restarts)
    }
    expect(udp.invalid + udp.breaks + udp.timing.invalid).toBe(0)
    expect(udp.maxGapMs).toBeLessThan(2000)
    for (const series of [udp.timing.pcr, udp.timing.video, udp.timing.audio])
      expect(series.backwards).toBe(0)
  } finally {
    hop.close()
    await link.close()
  }
}, 150000)
