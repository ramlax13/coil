// (c3) MediaMTX `forward` vs ffmpeg egress, against a real RTMP server (a 2nd MediaMTX as "platform").
const L = require('./lib.cjs')
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const http = require('http')

const PLAT = { rtmp: 19350, api: 19998 }
const platformCfg = {
  logLevel: 'info', api: true, apiAddress: `127.0.0.1:${PLAT.api}`,
  rtsp: false, hls: false, webrtc: false, srt: false, moq: false, playback: false, metrics: false, pprof: false,
  rtmp: true, rtmpAddress: `127.0.0.1:${PLAT.rtmp}`, rtmpEncryption: 'no',
  authInternalUsers: [{ user: 'any', pass: '', ips: [], permissions: [{ action: 'publish' }, { action: 'read' }, { action: 'api' }] }],
  paths: { 'live/fwd': {}, 'live/ffm': {} }
}
const cfgPath = path.join(L.OUT, 'platform.mediamtx.yml')
fs.writeFileSync(cfgPath, JSON.stringify(platformCfg))
const startPlatform = () => spawn(process.env.MEDIAMTX || path.join(L.ROOT, 'mediamtx', 'mediamtx.exe'), [cfgPath], { cwd: L.OUT, stdio: 'ignore' })
const platApi = (p) => new Promise((res) => http.get({ host: '127.0.0.1', port: PLAT.api, path: p }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => { try { res(JSON.parse(b)) } catch { res({}) } }) }).on('error', () => res({})))
const online = (p) => platApi(`/v3/paths/get/${p}`).then((r) => r.online)

;(async () => {
  const hub = L.startHub('c3', L.hubConfig({ paths: { 'stage/x': { forward: [{ dest: `rtmp://127.0.0.1:${PLAT.rtmp}/live/fwd` }] } } }))
  await L.waitFor(() => L.api('/v3/paths/list').then((r) => r.items), 10000)
  let plat = startPlatform()
  await L.waitFor(() => platApi('/v3/paths/list').then((r) => r.items), 10000)
  const enc = L.ffmpeg('c3-enc', ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-re', '-f', 'lavfi', '-i', 'sine=sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '3000k', '-maxrate', '3000k', '-bufsize', '6000k', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
    '-f', 'rtsp', '-rtsp_transport', 'tcp', `rtsp://127.0.0.1:${L.PORTS.rtsp}/stage/x`])
  await L.waitFor(() => L.api('/v3/paths/get/stage/x').then((r) => r.source), 10000)

  // Supervised ffmpeg egress (naive restart loop, 1s backoff) for comparison.
  let stopLoop = false
  ;(async () => {
    let n = 0
    while (!stopLoop) {
      const eg = L.ffmpeg(`c3-egress-${n++}`, ['-i', `rtmp://127.0.0.1:${L.PORTS.rtmp}/stage/x`, '-c', 'copy', '-f', 'flv', '-flvflags', 'no_duration_filesize', `rtmp://127.0.0.1:${PLAT.rtmp}/live/ffm`])
      await L.waitFor(() => eg.exited || stopLoop, 1e9, 100)
      if (!eg.exited) await eg.quit()
      await L.sleep(1000)
    }
  })()

  const both = async () => ({ forward: !!(await online('live/fwd')), ffmpegEgress: !!(await online('live/ffm')) })
  await L.sleep(6000)
  L.log('initial delivery:', JSON.stringify(await both()))

  const t = Date.now(); plat.kill(); await L.sleep(3000)
  plat = startPlatform(); const tBack = Date.now()
  const when = {}
  await L.waitFor(async () => {
    const s = await both()
    for (const k of Object.keys(s)) if (s[k] && !when[k]) when[k] = ((Date.now() - tBack) / 1000).toFixed(1) + 's after platform back'
    return Object.keys(when).length === 2
  }, 30000, 100)
  L.log('platform down 3s, then back → reconnect:', JSON.stringify(when))
  const p = await L.api('/v3/paths/get/stage/x')
  L.log('hub API readers on stage/x:', JSON.stringify(p.readers))

  stopLoop = true
  await L.sleep(1500)
  await enc.quit(); plat.kill(); await L.stopHub(hub)
  process.exit(0)
})()
