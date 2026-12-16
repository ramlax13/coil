// (d) Latency added by the hub. Source flips black/white every 2s; we timestamp the flip
// where it enters the publisher's encoder and where it leaves the reader's decoder.
const L = require('./lib.cjs')

const ENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '30', '-pix_fmt', 'yuv420p', '-b:v', '1500k']
const pubGraph = "[0:v]geq=lum='if(gte(mod(T\\,4)\\,2)\\,235\\,16)':cb=128:cr=128,split[a][b];[a]signalstats,metadata=print:key=lavfi.signalstats.YAVG,nullsink"
const SRC = ['-re', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30']
const READ_VF = ['-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-']

function risingEdges(proc) {
  const edges = []
  let prev = null
  for (const { at, line } of proc.stderrLines) {
    const m = line.match(/YAVG=([\d.]+)/)
    if (!m) continue
    const hi = Number(m[1]) > 100
    if (prev === false && hi) edges.push(at)
    prev = hi
  }
  return edges
}

function latencies(pub, rd) {
  const p = risingEdges(pub), r = risingEdges(rd)
  return r.map((t) => { const src = p.filter((x) => x <= t).pop(); return src ? t - src : null }).filter((x) => x !== null && x < 3000).slice(1) // drop first (startup)
}

const stats = (xs) => xs.length ? { n: xs.length, median: xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)], min: xs[0], max: xs[xs.length - 1] } : { n: 0 }

async function run(name, setup) {
  const procs = await setup()
  await L.sleep(22000)
  const [pub, rd] = [procs[0], procs[procs.length - 1]]
  const res = stats(latencies(pub, rd))
  for (const p of procs.slice().reverse()) await p.quit()
  L.log(name.padEnd(34), JSON.stringify(res))
  return res
}

const info = ['-loglevel', 'info']
const rtsp = (p) => `rtsp://127.0.0.1:${L.PORTS.rtsp}/${p}`

;(async () => {
  const hub = L.startHub('d', L.hubConfig({ paths: { 'src/d': {}, 'stage/d': {} } }))
  await L.waitFor(() => L.api('/v3/paths/list').then((r) => r.items), 10000)
  const lowDelay = ['-fflags', 'nobuffer', '-flags', 'low_delay']

  await run('baseline: direct mpegts/tcp', async () => {
    const rd = L.ffmpeg('d-direct-read', [...info, ...lowDelay, '-i', 'tcp://127.0.0.1:19000?listen=1', ...READ_VF])
    await L.sleep(500)
    const pub = L.ffmpeg('d-direct-pub', [...info, ...SRC, '-filter_complex', pubGraph, '-map', '[b]', ...ENC, '-f', 'mpegts', 'tcp://127.0.0.1:19000'])
    return [pub, rd]
  })

  await run('hub: rtsp in -> rtsp out', async () => {
    const pub = L.ffmpeg('d-hub-pub', [...info, ...SRC, '-filter_complex', pubGraph, '-map', '[b]', ...ENC, '-f', 'rtsp', '-rtsp_transport', 'tcp', rtsp('src/d')])
    await L.pathReady('src/d')
    const rd = L.ffmpeg('d-hub-read', [...info, ...lowDelay, '-rtsp_transport', 'tcp', '-i', rtsp('src/d'), ...READ_VF])
    return [pub, rd]
  })

  await run('hub: rtmp in (OBS-like) -> rtsp out', async () => {
    const pub = L.ffmpeg('d-rtmp-pub', [...info, ...SRC, '-filter_complex', pubGraph, '-map', '[b]', ...ENC, '-f', 'flv', `rtmp://127.0.0.1:${L.PORTS.rtmp}/src/d`])
    await L.pathReady('src/d')
    const rd = L.ffmpeg('d-rtmp-read', [...info, ...lowDelay, '-rtsp_transport', 'tcp', '-i', rtsp('src/d'), ...READ_VF])
    return [pub, rd]
  })

  await run('hub: 2 hops (copy relay worker)', async () => {
    const pub = L.ffmpeg('d-2hop-pub', [...info, ...SRC, '-filter_complex', pubGraph, '-map', '[b]', ...ENC, '-f', 'rtsp', '-rtsp_transport', 'tcp', rtsp('src/d')])
    await L.pathReady('src/d')
    const relay = L.ffmpeg('d-2hop-relay', ['-rtsp_transport', 'tcp', '-i', rtsp('src/d'), '-c', 'copy', '-f', 'rtsp', '-rtsp_transport', 'tcp', rtsp('stage/d')])
    await L.pathReady('stage/d')
    const rd = L.ffmpeg('d-2hop-read', [...info, ...lowDelay, '-rtsp_transport', 'tcp', '-i', rtsp('stage/d'), ...READ_VF])
    return [pub, relay, rd]
  })

  await L.stopHub(hub)
})()
