// (a) Which codec/protocol combos survive publish → hub → RTSP/TCP read?
const L = require('./lib.cjs')
const path = require('path')

const SRC = ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000']
const V = {
  h264: ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '60', '-pix_fmt', 'yuv420p', '-b:v', '2500k'],
  hevc: ['-c:v', 'libx265', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '60', '-pix_fmt', 'yuv420p', '-b:v', '2500k', '-x265-params', 'log-level=error'],
  av1s: ['-strict','experimental','-c:v','libsvtav1','-preset','12','-g','60','-pix_fmt','yuv420p','-b:v','2500k'],
  av1: ['-c:v', 'libsvtav1', '-preset', '12', '-g', '60', '-pix_fmt', 'yuv420p', '-b:v', '2500k']
}
const A = { aac: ['-c:a', 'aac', '-b:a', '128k', '-ac', '2'], opus: ['-c:a', 'libopus', '-b:a', '128k', '-ac', '2'] }

const cases = [ { id: 'rtsp-av1-strict', v: 'av1s', a: 'opus', proto: 'rtsp' }, { id: 'srt-av1-opus', v: 'av1', a: 'opus', proto: 'srt' } ]; const _unused = [
  { id: 'rtsp-h264-aac', v: 'h264', a: 'aac', proto: 'rtsp' },
  { id: 'rtsp-hevc-aac', v: 'hevc', a: 'aac', proto: 'rtsp' },
  { id: 'rtsp-h264-opus', v: 'h264', a: 'opus', proto: 'rtsp' },
  { id: 'rtsp-av1-opus', v: 'av1', a: 'opus', proto: 'rtsp' },
  { id: 'rtmp-h264-aac', v: 'h264', a: 'aac', proto: 'rtmp' },   // what OBS sends by default
  { id: 'rtmp-hevc-aac', v: 'hevc', a: 'aac', proto: 'rtmp' },   // enhanced RTMP
  { id: 'srt-h264-aac', v: 'h264', a: 'aac', proto: 'srt' },
  { id: 'srt-hevc-opus', v: 'hevc', a: 'opus', proto: 'srt' }
]

const pubOut = (proto, p) => ({
  rtsp: ['-f', 'rtsp', '-rtsp_transport', 'tcp', `rtsp://127.0.0.1:${L.PORTS.rtsp}/${p}`],
  rtmp: ['-f', 'flv', `rtmp://127.0.0.1:${L.PORTS.rtmp}/${p}`],
  srt: ['-f', 'mpegts', `srt://127.0.0.1:${L.PORTS.srt}?streamid=publish:${p}&pkt_size=1316`]
}[proto])

;(async () => {
  const paths = Object.fromEntries(cases.map((c) => [`src/${c.id}`, {}]))
  const hub = L.startHub('a', L.hubConfig({ paths }))
  await L.waitFor(() => L.api('/v3/paths/list').then((r) => r.items), 10000)
  const results = []
  for (const c of cases) {
    const p = `src/${c.id}`
    const pub = L.ffmpeg(`a-pub-${c.id}`, [...SRC, ...V[c.v], ...A[c.a], ...pubOut(c.proto, p)])
    const ready = await L.pathReady(p)
    const tracks = ready ? ready.tracks : null
    const file = path.join(L.OUT, `a-${c.id}.mkv`)
    const rd = L.ffmpeg(`a-read-${c.id}`, ['-rtsp_transport', 'tcp', '-i', `rtsp://127.0.0.1:${L.PORTS.rtsp}/${p}`, '-c', 'copy', '-t', '4', '-y', file])
    await L.waitFor(() => rd.exited, 20000, 100)
    if (!rd.exited) await rd.quit()
    await pub.quit()
    const probe = L.ffprobe(file)
    const streams = (probe.streams || []).map((s) => s.codec_name + (s.width ? `@${s.width}x${s.height}` : '') + (s.sample_rate ? `@${s.sample_rate}/${s.channels}ch` : ''))
    const errs = [...pub.stderrLines, ...rd.stderrLines].map((x) => x.line).filter((l) => /error|invalid|not supported|unsupported/i.test(l)).slice(0, 2)
    const r = { case: c.id, hubTracks: tracks, readBack: streams.join(' + '), duration: probe.format && probe.format.duration, errs }
    results.push(r)
    L.log(JSON.stringify(r))
  }
  await L.stopHub(hub)
  require('fs').writeFileSync(path.join(L.OUT, 'a2-results.json'), JSON.stringify(results, null, 2))
})()
