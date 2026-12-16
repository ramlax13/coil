// Isolate the egress DTS rewrites seen in (b): B-frames? RTSP read? alwaysAvailable?
// Stage publisher = an encode worker fed from lavfi (no disruption). Count egress DTS fix-ups in 20s.
const L = require('./lib.cjs')
const rtsp = (p) => `rtsp://127.0.0.1:${L.PORTS.rtsp}/${p}`
const DEST = 'rtmp://127.0.0.1:19350/live/key'
const tracks = [{ codec: 'H264' }, { codec: 'MPEG4Audio', sampleRate: 48000, channelCount: 2 }]

const cases = [
  { id: 'bframes  + rtsp read + plain path', bf: 2, read: 'rtsp', aa: false },
  { id: 'bframes  + rtsp read + alwaysAvail', bf: 2, read: 'rtsp', aa: true },
  { id: 'no-bf    + rtsp read + alwaysAvail', bf: 0, read: 'rtsp', aa: true },
  { id: 'bframes  + srt  read + alwaysAvail', bf: 2, read: 'srt', aa: true },
  { id: 'bframes  + rtmp read + alwaysAvail', bf: 2, read: 'rtmp', aa: true }
]

;(async () => {
  for (const c of cases) {
    const hub = L.startHub('b2', L.hubConfig({ paths: { 'stage/x': c.aa ? { alwaysAvailable: true, alwaysAvailableTracks: tracks } : {} } }))
    await L.waitFor(() => L.api('/v3/paths/list').then((r) => r.items), 10000)
    const platform = L.ffmpeg('b2-platform', ['-listen', '1', '-i', DEST, '-c', 'copy', '-f', 'null', '-'])
    const enc = L.ffmpeg('b2-enc', ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-re', '-f', 'lavfi', '-i', 'sine=sample_rate=48000',
      '-c:v', 'libx264', '-preset', 'veryfast', '-bf', String(c.bf), '-b:v', '3000k', '-maxrate', '3000k', '-bufsize', '6000k', '-g', '60', '-sc_threshold', '0', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-f', 'rtsp', '-rtsp_transport', 'tcp', rtsp('stage/x')])
    await L.waitFor(() => L.api('/v3/paths/get/stage/x').then((r) => r.source), 10000)
    const input = {
      rtsp: ['-rtsp_transport', 'tcp', '-i', rtsp('stage/x')],
      srt: ['-i', `srt://127.0.0.1:${L.PORTS.srt}?streamid=read:stage/x`],
      rtmp: ['-i', `rtmp://127.0.0.1:${L.PORTS.rtmp}/stage/x`]
    }[c.read]
    const egress = L.ffmpeg('b2-egress', [...input, '-c', 'copy', '-f', 'flv', '-flvflags', 'no_duration_filesize', DEST])
    await L.sleep(20000)
    for (const p of [enc, egress, platform]) await p.quit()
    await L.stopHub(hub)
    const fix = egress.stderrLines.filter((x) => /Non-monotonic DTS|Invalid DTS/.test(x.line)).length
    L.log(`${c.id}: egress DTS fix-ups=${fix}, packets out ≈ ${egress.lastProgress()?.out_time_us / 1e6 | 0}s, platform alive at end=${!platform.exited || platform.exited.code === 0}`)
  }
})()
