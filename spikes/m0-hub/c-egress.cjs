// (c) Egress behavior when the destination dies or black-holes; ffmpeg egress vs MediaMTX `forward`.
const L = require('./lib.cjs')
const net = require('net')

const DEST_PORT = 19350, PROXY_PORT = 19351
const rtsp = (p) => `rtsp://127.0.0.1:${L.PORTS.rtsp}/${p}`

// TCP proxy we can freeze (stop reading) to simulate a stalled network path / hung ingest server.
function freezableProxy() {
  const conns = []
  const srv = net.createServer((c) => {
    const up = net.connect(DEST_PORT, '127.0.0.1')
    c.pipe(up); up.pipe(c)
    c.on('error', () => {}); up.on('error', () => {})
    conns.push({ c, up })
  }).listen(PROXY_PORT, '127.0.0.1')
  return {
    freeze: () => conns.forEach(({ c, up }) => { c.unpipe(up); c.pause(); up.unpipe(c) }),
    close: () => { conns.forEach(({ c, up }) => { c.destroy(); up.destroy() }); srv.close() }
  }
}

const platform = (name) => L.ffmpeg(name, ['-listen', '1', '-i', `rtmp://127.0.0.1:${DEST_PORT}/live/key`, '-c', 'copy', '-f', 'null', '-'])
const egress = (name, port, extra = []) => L.ffmpeg(name, ['-i', `rtmp://127.0.0.1:${L.PORTS.rtmp}/stage/x`, '-c', 'copy', ...extra, '-f', 'flv', '-flvflags', 'no_duration_filesize', `rtmp://127.0.0.1:${port}/live/key`])

function stallInfo(p, since) {
  const after = p.progress.filter((x) => x.at > since)
  const lastAdvance = after.reduce((acc, x, i) => (i && x.out_time_us > after[i - 1].out_time_us ? x.at : acc), since)
  return { progressEventsAfter: after.length, outTimeLastAdvancedMsAfter: lastAdvance - since, exitedMsAfter: p.exited ? p.exited.at - since : null }
}

;(async () => {
  const hub = L.startHub('c', L.hubConfig({ paths: { 'stage/x': {}, 'stage/fwd': { forward: [{ dest: `rtmp://127.0.0.1:${DEST_PORT}/live/key` }] } } }))
  await L.waitFor(() => L.api('/v3/paths/list').then((r) => r.items), 10000)
  const enc = (p) => L.ffmpeg(`c-enc-${p.replace('/', '-')}`, ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-re', '-f', 'lavfi', '-i', 'sine=sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '3000k', '-maxrate', '3000k', '-bufsize', '6000k', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
    '-f', 'rtsp', '-rtsp_transport', 'tcp', rtsp(p)])
  const e1 = enc('stage/x')
  await L.waitFor(() => L.api('/v3/paths/get/stage/x').then((r) => r.source), 10000)

  // c1: destination process dies
  let plat = platform('c1-platform')
  await L.sleep(300)
  let eg = egress('c1-egress', DEST_PORT)
  await L.sleep(6000)
  let t = Date.now(); plat.kill()
  await L.sleep(8000)
  L.log('c1 destination killed →', JSON.stringify(stallInfo(eg, t)))
  await eg.quit()

  // c2: destination black-holes (stalled TCP), with and without -rw_timeout
  for (const [label, extra] of [['no rw_timeout', []], ['rw_timeout 5s', ['-rw_timeout', '5000000']]]) {
    plat = platform(`c2-platform-${extra.length}`)
    await L.sleep(300)
    const px = freezableProxy()
    eg = egress(`c2-egress-${extra.length}`, PROXY_PORT, extra)
    await L.sleep(6000)
    t = Date.now(); px.freeze()
    await L.sleep(20000)
    L.log(`c2 destination stalled (${label}) →`, JSON.stringify(stallInfo(eg, t)))
    await eg.quit(3000); px.close(); await plat.quit(2000)
  }

  // c3: MediaMTX native forward: destination dies, comes back
  plat = platform('c3-platform-1')
  await L.sleep(300)
  const e2 = enc('stage/fwd')
  await L.sleep(6000)
  const fwdPlatOk = plat.progress.length > 0 && plat.lastProgress().out_time_us > 0
  t = Date.now(); plat.kill()
  await L.sleep(3000)
  plat = platform('c3-platform-2')
  const back = await L.waitFor(() => plat.progress.find((x) => x.out_time_us > 0), 60000, 100)
  L.log('c3 forward: initially delivering =', fwdPlatOk, '| reconnected to restarted destination after', back ? ((back.at - t) / 1000).toFixed(1) + 's (dest down 3s)' : 'NO (60s)')
  const p = await L.api('/v3/paths/get/stage/fwd')
  L.log('c3 API view of forward path:', JSON.stringify({ readers: p.readers, keys: Object.keys(p) }))
  L.log('c3 hub log lines about forward:', JSON.stringify(hub.lines.filter((l) => /forward/i.test(l)).slice(0, 8), null, 1))
  await plat.quit(2000)

  for (const x of [e1, e2]) await x.quit()
  await L.stopHub(hub)
})()
