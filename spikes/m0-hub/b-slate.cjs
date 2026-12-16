// (b) Source loss → slate → live, through the full topology:
//   OBS-sim --rtmp--> hub src/live (alwaysAvailable) --rtsp--> encode worker --rtsp--> hub stage/main (alwaysAvailable)
//   --rtsp--> egress worker --rtmp--> "platform" (ffmpeg RTMP listener recording to dest.mkv)
// Timeline: live 720p30 → OBS hard-killed → slate → OBS back at 1080p60 → encode worker hard-killed → restarted.
const L = require('./lib.cjs')
const path = require('path')
const fs = require('fs')

const variant = process.argv[2] || 'default'  // 'default' | 'slatefile'
const rtsp = (p) => `rtsp://127.0.0.1:${L.PORTS.rtsp}/${p}`
const DEST = 'rtmp://127.0.0.1:19350/live/key'
const destFile = path.join(L.OUT, `b-${variant}${process.env.ENC_WALLCLOCK ? '-wc' : ''}-dest.mkv`)

const tracks = [{ codec: 'H264' }, { codec: 'MPEG4Audio', sampleRate: 48000, channelCount: 2 }]
const aa = variant === 'slatefile'
  ? { alwaysAvailable: true, alwaysAvailableFile: path.join(L.OUT, 'slate.mp4') }
  : { alwaysAvailable: true, alwaysAvailableTracks: tracks }

const obs = (name, size, rate) => L.ffmpeg(name, [
  '-re', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}`, '-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
  '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', String(rate * 2), '-pix_fmt', 'yuv420p', '-b:v', '4000k',
  '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-f', 'flv', `rtmp://127.0.0.1:${L.PORTS.rtmp}/src/live`])

// Live encode with normalized output params (the design's §6.3 defaults).
const encoder = (name) => L.ffmpeg(name, [
  ...(process.env.ENC_WALLCLOCK ? ['-use_wallclock_as_timestamps', '1'] : []), '-rtsp_transport', 'tcp', '-i', rtsp('src/live'),
  '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p',
  '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '3000k', '-maxrate', '3000k', '-bufsize', '6000k', '-g', '60', '-sc_threshold', '0',
  '-af', 'aresample=48000:async=1', '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
  '-f', 'rtsp', '-rtsp_transport', 'tcp', rtsp('stage/main')])

function progressGaps(p) {
  let max = 0, at = 0
  for (let i = 1; i < p.progress.length; i++) { const g = p.progress[i].at - p.progress[i - 1].at; if (g > max) { max = g; at = p.progress[i - 1].at } }
  return { events: p.progress.length, maxGapMs: max }
}

;(async () => {
  if (variant === 'slatefile') {
    // A branded slate MP4 at the *stage* format, as the engine would generate it.
    require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=1280x720:r=30,drawtext=text=BE RIGHT BACK:fontcolor=white:fontsize=72:x=(w-tw)/2:y=(h-th)/2', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '4', '-c:v', 'libx264', '-g', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(L.OUT, 'slate.mp4')])
  }
  const hub = L.startHub(`b-${variant}`, L.hubConfig({ paths: { 'src/live': { alwaysAvailable: true, alwaysAvailableTracks: tracks }, 'stage/main': aa } }))
  await L.waitFor(() => L.api('/v3/paths/list').then((r) => r.items), 10000)

  const platform = L.ffmpeg('b-platform', ['-listen', '1', '-i', DEST, '-c', 'copy', '-y', destFile])
  let pub = obs('b-obs-720p30', '1280x720', 30)
  await L.waitFor(() => L.api('/v3/paths/get/src/live').then((r) => r.source), 15000)
  let enc = encoder('b-encoder-1')
  await L.waitFor(() => L.api('/v3/paths/get/stage/main').then((r) => r.source), 15000)
  const egress = L.ffmpeg('b-egress', ['-i', `rtmp://127.0.0.1:${L.PORTS.rtmp}/stage/main`, '-c', 'copy', '-f', 'flv', '-flvflags', 'no_duration_filesize', DEST])
  const tStart = Date.now()
  const drift = () => { const f = egress.progress.find((p) => p.out_time_us > 0); const l = egress.lastProgress(); if (!f || !l) return 'n/a'; const media = (l.out_time_us - f.out_time_us) / 1e6, wall = (l.at - f.at) / 1000; return `media ${media.toFixed(2)}s vs wall ${wall.toFixed(2)}s → drift ${(media - wall).toFixed(2)}s` }
  const mark = (s) => L.log(`--- ${s} (t+${((Date.now() - tStart) / 1000).toFixed(1)}s) egress: ${drift()}`)

  mark('live 720p30'); await L.sleep(15000)
  mark('OBS hard-killed'); pub.kill(); await L.sleep(15000)
  const pathDuringLoss = await L.api('/v3/paths/get/src/live')
  mark(`OBS back at 1080p60 (src/live ready during loss=${pathDuringLoss.ready}, source=${JSON.stringify(pathDuringLoss.source)})`)
  pub = obs('b-obs-1080p60', '1920x1080', 60); await L.sleep(15000)
  mark('encoder hard-killed'); const enc1 = enc; enc.kill(); await L.sleep(5000)
  mark('encoder restarted'); enc = encoder('b-encoder-2'); await L.sleep(15000)
  mark('stopping'); await L.sleep(1)

  const alive = { platform: !platform.exited, egress: !egress.exited, encoder1_beforeKill: enc1.exited && enc1.exited.sig ? 'killed by us' : enc1.exited, encoder2: !enc.exited }
  for (const p of [pub, enc, egress]) await p.quit()
  await L.waitFor(() => platform.exited, 8000, 100); if (!platform.exited) await platform.quit()
  await L.stopHub(hub)

  const wall = (Date.now() - tStart) / 1000
  const res = {
    variant, alive,
    encoder1: progressGaps(enc1), encoder2: progressGaps(enc), egress: progressGaps(egress),
    dest: { probe: L.ffprobe(destFile).streams?.map((s) => `${s.codec_type}:${s.codec_name}${s.width ? '@' + s.width + 'x' + s.height : ''}`), duration: L.ffprobe(destFile).format?.duration, wallClockApprox: wall.toFixed(1), video: L.ptsGaps(destFile, 'v'), audio: L.ptsGaps(destFile, 'a') },
    hubLog: hub.lines.filter((l) => /src\/live|stage\/main/.test(l) && /(ERR|WAR|offline|online|ready|closed|publish|stream is)/i.test(l)).slice(0, 25)
  }
  fs.writeFileSync(path.join(L.OUT, `b-${variant}-results.json`), JSON.stringify(res, null, 2))
  console.log(JSON.stringify(res, null, 2))
  // Contact sheet: one frame every 4s of what the platform received.
  require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', destFile, '-vf', 'fps=1/4,scale=320:180,tile=4x4', '-frames:v', '1', '-update', '1', path.join(L.OUT, `b-${variant}-contact.png`)])
})()
