// M0 spike harness: start a MediaMTX hub + ffmpeg workers, observe them.
const { spawn, spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const http = require('http')

const ROOT = __dirname
// Set MEDIAMTX to the mediamtx binary (v1.21.2 was used for the M0 results).
const MTX = process.env.MEDIAMTX || path.join(ROOT, 'mediamtx', 'mediamtx.exe')
const OUT = path.join(ROOT, 'out')
fs.mkdirSync(OUT, { recursive: true })

const PORTS = { rtsp: 18554, rtmp: 11935, srt: 18890, api: 19997 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const ts = () => ((Date.now() - t0) / 1000).toFixed(2).padStart(7)
const log = (...a) => console.log(`[${ts()}]`, ...a)

function hubConfig({ paths = {}, users, bind = '127.0.0.1' } = {}) {
  return {
    logLevel: 'info',
    logDestinations: ['stdout'],
    api: true,
    apiAddress: `127.0.0.1:${PORTS.api}`,
    metrics: false, pprof: false, playback: false, hls: false, webrtc: false, moq: false,
    rtsp: true,
    rtspTransports: ['tcp'],
    rtspEncryption: 'no',
    rtspAddress: `${bind}:${PORTS.rtsp}`,
    rtmp: true,
    rtmpEncryption: 'no',
    rtmpAddress: `${bind}:${PORTS.rtmp}`,
    srt: true,
    srtAddress: `${bind}:${PORTS.srt}`,
    authMethod: 'internal',
    authInternalUsers: users || [
      { user: 'any', pass: '', ips: ['127.0.0.1', '::1'], permissions: [{ action: 'publish' }, { action: 'read' }, { action: 'api' }] }
    ],
    // JSON is valid YAML. No all_others entry: undeclared paths are rejected.
    paths
  }
}

function startHub(name, cfg) {
  const cfgPath = path.join(OUT, `${name}.mediamtx.yml`)
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))
  const logFile = fs.createWriteStream(path.join(OUT, `${name}.mediamtx.log`))
  const p = spawn(MTX, [cfgPath], { cwd: OUT })
  p.stdout.pipe(logFile)
  p.stderr.pipe(logFile)
  p.lines = []
  p.stdout.on('data', (d) => p.lines.push(...d.toString().split('\n').filter(Boolean)))
  return p
}

async function api(p) {
  return new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: PORTS.api, path: p }, (res) => {
      let b = ''
      res.on('data', (d) => (b += d))
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch { resolve({ raw: b, status: res.statusCode }) } })
    }).on('error', (e) => resolve({ error: e.code }))
  })
}

async function waitFor(fn, timeoutMs = 15000, every = 200) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await sleep(every)
  }
  return null
}

const pathReady = (name) => waitFor(async () => {
  const r = await api(`/v3/paths/get/${name}`)
  return r && r.ready ? r : null
})

// ffmpeg worker with line-buffered -progress parsing.
function ffmpeg(name, args, { quiet = true } = {}) {
  const level = args.includes('-loglevel') ? [] : ['-loglevel', 'warning']
  const full = ['-hide_banner', '-nostats', ...level, '-progress', 'pipe:1', '-stats_period', '0.5', ...args]
  const p = spawn('ffmpeg', full, { stdio: ['pipe', 'pipe', 'pipe'] })
  const errLog = fs.createWriteStream(path.join(OUT, `${name}.ffmpeg.log`))
  errLog.write(`ffmpeg ${full.join(' ')}\n\n`)
  p.name = name
  p.progress = []          // { at, out_time_us, fps, speed, drop, dup }
  p.stderrLines = []
  p.exited = null
  let buf = ''
  let cur = {}
  p.stdout.on('data', (d) => {
    buf += d.toString()
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      const eq = line.indexOf('=')
      if (eq < 0) continue
      const k = line.slice(0, eq), v = line.slice(eq + 1)
      cur[k] = v
      if (k === 'progress') {
        p.progress.push({ at: Date.now(), out_time_us: Number(cur.out_time_us), fps: Number(cur.fps), speed: cur.speed, drop: Number(cur.drop_frames), dup: Number(cur.dup_frames), bitrate: cur.bitrate })
        cur = {}
      }
    }
  })
  let ebuf = ''
  p.stderr.on('data', (d) => {
    errLog.write(d)
    ebuf += d.toString()
    let i
    while ((i = ebuf.indexOf('\n')) >= 0) {
      const line = ebuf.slice(0, i).trim()
      ebuf = ebuf.slice(i + 1)
      if (line) { p.stderrLines.push({ at: Date.now(), line }); if (!quiet) log(`  ${name}: ${line}`) }
    }
  })
  p.on('exit', (code, sig) => { p.exited = { at: Date.now(), code, sig }; log(`${name} exited code=${code} sig=${sig}`) })
  p.lastProgress = () => p.progress[p.progress.length - 1]
  p.quit = async (graceMs = 5000) => {
    if (p.exited) return p.exited
    try { p.stdin.write('q') } catch {}
    const ok = await waitFor(() => p.exited, graceMs, 50)
    if (!ok) { p.kill(); await waitFor(() => p.exited, 3000, 50) }
    return p.exited
  }
  return p
}

function ffprobe(file, extra = []) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels:format=duration', '-of', 'json', ...extra, file], { encoding: 'utf8' })
  try { return JSON.parse(r.stdout) } catch { return { error: r.stderr } }
}

// Count PTS gaps in a recorded file: returns largest gap per stream type.
function ptsGaps(file, type = 'v') {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', `${type}:0`, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8', maxBuffer: 64 << 20 })
  const pts = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
  let maxGap = 0, at = 0
  for (let i = 1; i < pts.length; i++) {
    const g = pts[i] - pts[i - 1]
    if (g > maxGap) { maxGap = g; at = pts[i - 1] }
  }
  return { packets: pts.length, first: pts[0], last: pts[pts.length - 1], maxGap: +maxGap.toFixed(3), maxGapAt: +at.toFixed(2) }
}

async function stopHub(hub) {
  if (hub.exitCode !== null) return
  hub.kill()
  await waitFor(() => hub.exitCode !== null || hub.signalCode !== null, 5000, 50)
}

module.exports = { ROOT, OUT, PORTS, sleep, log, ts, hubConfig, startHub, stopHub, api, waitFor, pathReady, ffmpeg, ffprobe, ptsGaps }
