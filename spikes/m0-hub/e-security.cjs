// (e) Binding + auth model: internal listeners localhost-only; external RTMP ingest with per-input key;
// internal workers use an engine-generated credential; no anonymous access anywhere.
const L = require('./lib.cjs')
const net = require('net')
const os = require('os')
const crypto = require('crypto')

const LAN = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address
const INTERNAL = { user: 'engine', pass: crypto.randomBytes(16).toString('hex') }
const INGEST = { user: 'obs', pass: crypto.randomBytes(12).toString('hex') }

const cfg = L.hubConfig({ paths: { 'src/live': {}, 'stage/x': {} } })
cfg.rtmpAddress = `0.0.0.0:${L.PORTS.rtmp}`            // external ingest enabled for this pipeline
cfg.rtspAddress = `127.0.0.1:${L.PORTS.rtsp}`          // internal only
cfg.srtAddress = `127.0.0.1:${L.PORTS.srt}`            // internal only
cfg.authInternalUsers = [
  { user: INGEST.user, pass: INGEST.pass, ips: [], permissions: [{ action: 'publish', path: 'src/live' }] },
  { user: INTERNAL.user, pass: INTERNAL.pass, ips: ['127.0.0.1', '::1'], permissions: [{ action: 'publish' }, { action: 'read' }] },
  { user: 'any', pass: '', ips: ['127.0.0.1', '::1'], permissions: [{ action: 'api' }] }
]

const tcpOpen = (host, port) => new Promise((res) => {
  const s = net.connect({ host, port, timeout: 1500 }, () => { s.destroy(); res('OPEN') })
  s.on('error', (e) => res(e.code)); s.on('timeout', () => { s.destroy(); res('TIMEOUT') })
})

// Try to publish for 4s; report whether the path came online with that publisher.
async function tryPublish(label, url, fmt, pathName) {
  const p = L.ffmpeg(`e-pub-${label.replace(/\W+/g, '_')}`, ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-pix_fmt', 'yuv420p', '-t', '6',
    ...(fmt === 'rtsp' ? ['-f', 'rtsp', '-rtsp_transport', 'tcp'] : ['-f', 'flv']), url])
  const ok = await L.waitFor(() => L.api(`/v3/paths/get/${pathName}`).then((r) => r.online), 4000, 200)
  await p.quit(2000)
  await L.waitFor(() => L.api(`/v3/paths/get/${pathName}`).then((r) => !r.online), 4000, 200)
  return ok ? 'ACCEPTED' : 'rejected'
}

async function tryRead(label, url) {
  const p = L.ffmpeg(`e-read-${label.replace(/\W+/g, '_')}`, ['-rw_timeout', '4000000', '-i', url, '-t', '1', '-f', 'null', '-'])
  await L.waitFor(() => p.exited, 8000, 100)
  if (!p.exited) await p.quit(1000)
  const got = p.progress.some((x) => x.out_time_us > 0)
  return got ? 'ALLOWED' : 'denied'
}

;(async () => {
  if (!LAN) { console.log('no LAN interface found; skipping'); return }
  const hub = L.startHub('e', cfg)
  await L.waitFor(() => L.api('/v3/paths/list').then((r) => r.items), 10000)
  const R = (u) => `rtmp://${u}`
  const results = []
  const rec = (k, v) => { results.push([k, v]); L.log(k.padEnd(62), v) }

  rec(`TCP ${LAN}:${L.PORTS.rtsp} (internal RTSP) from LAN`, await tcpOpen(LAN, L.PORTS.rtsp))
  rec(`TCP ${LAN}:${L.PORTS.api} (API) from LAN`, await tcpOpen(LAN, L.PORTS.api))
  rec(`TCP ${LAN}:${L.PORTS.srt} (SRT, UDP — n/a for TCP probe)`, 'skipped')
  rec(`TCP ${LAN}:${L.PORTS.rtmp} (external RTMP ingest) from LAN`, await tcpOpen(LAN, L.PORTS.rtmp))

  rec('publish src/live via LAN RTMP, no creds', await tryPublish('lan-nocreds', R(`${LAN}:${L.PORTS.rtmp}/src/live`), 'rtmp', 'src/live'))
  rec('publish src/live via LAN RTMP, wrong key', await tryPublish('lan-wrong', R(`${LAN}:${L.PORTS.rtmp}/src/live?user=obs&pass=nope`), 'rtmp', 'src/live'))
  rec('publish src/live via LAN RTMP, ingest key', await tryPublish('lan-ok', R(`${LAN}:${L.PORTS.rtmp}/src/live?user=${INGEST.user}&pass=${INGEST.pass}`), 'rtmp', 'src/live'))
  rec('publish stage/x via LAN RTMP, ingest key (wrong path)', await tryPublish('lan-stage', R(`${LAN}:${L.PORTS.rtmp}/stage/x?user=${INGEST.user}&pass=${INGEST.pass}`), 'rtmp', 'stage/x'))
  rec('publish stage/x via LAN RTMP, internal creds (wrong IP)', await tryPublish('lan-internal', R(`${LAN}:${L.PORTS.rtmp}/stage/x?user=${INTERNAL.user}&pass=${INTERNAL.pass}`), 'rtmp', 'stage/x'))
  rec('publish stage/x localhost RTSP, no creds', await tryPublish('lo-nocreds', `rtsp://127.0.0.1:${L.PORTS.rtsp}/stage/x`, 'rtsp', 'stage/x'))
  rec('publish stage/x localhost RTSP, internal creds', await tryPublish('lo-internal', `rtsp://${INTERNAL.user}:${INTERNAL.pass}@127.0.0.1:${L.PORTS.rtsp}/stage/x`, 'rtsp', 'stage/x'))
  const undeclared = await tryPublish('lo-undeclared', `rtsp://${INTERNAL.user}:${INTERNAL.pass}@127.0.0.1:${L.PORTS.rtsp}/not/declared`, 'rtsp', 'not/declared')
  rec('publish undeclared path, internal creds', undeclared)

  // Readers, while an internal publisher is live on stage/x
  const pub = L.ffmpeg('e-live', ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-pix_fmt', 'yuv420p', '-f', 'rtsp', '-rtsp_transport', 'tcp', `rtsp://${INTERNAL.user}:${INTERNAL.pass}@127.0.0.1:${L.PORTS.rtsp}/stage/x`])
  await L.waitFor(() => L.api('/v3/paths/get/stage/x').then((r) => r.online), 8000)
  rec('read stage/x via LAN RTMP, no creds', await tryRead('lan-nocreds', R(`${LAN}:${L.PORTS.rtmp}/stage/x`)))
  rec('read stage/x via LAN RTMP, ingest key', await tryRead('lan-ingest', R(`${LAN}:${L.PORTS.rtmp}/stage/x?user=${INGEST.user}&pass=${INGEST.pass}`)))
  rec('read stage/x via localhost RTMP, no creds', await tryRead('lo-nocreds', R(`127.0.0.1:${L.PORTS.rtmp}/stage/x`)))
  rec('read stage/x via localhost RTMP, internal creds', await tryRead('lo-internal', R(`127.0.0.1:${L.PORTS.rtmp}/stage/x?user=${INTERNAL.user}&pass=${INTERNAL.pass}`)))
  await pub.quit()

  // Do secrets leak into the hub's own log?
  const leaks = hub.lines.filter((l) => l.includes(INGEST.pass) || l.includes(INTERNAL.pass))
  rec('hub log lines containing a password', String(leaks.length))
  await L.stopHub(hub)
})()
