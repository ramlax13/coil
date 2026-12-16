// Draws Coil's logo, icon and favicon, and renders the bitmaps the app and its installer need.
//
//   npm run brand
//
// Runs under Electron because a browser is the one SVG renderer already installed. Every file it
// writes is committed, so this only needs running again when the artwork changes. docs/brand.md says
// what each file is for.
//
// The mark is a cable with coils in it, running left to right like a pipeline, ending in a green dot:
// the live signal. The coils are a prolate trochoid (a point on a rolling wheel, outside its rim).
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, BrowserWindow } from 'electron'

const root = join(import.meta.dirname, '..')

const COLORS = {
  copper: '#E07A3F',
  signal: '#22C55E',
  ink: '#020617',
  slate: '#1E293B',
  paper: '#F1F5F9'
}

const f = (n) => Math.round(n * 10) / 10

/** Points along `loops` coils, each a step of 2πa forward, reaching b above and below the line. */
function coils({ loops, a, b }) {
  const points = []
  const steps = loops * 72
  for (let i = 0; i <= steps; i++) {
    const t = Math.PI + (loops * 2 * Math.PI * i) / steps
    points.push([a * t - b * Math.sin(t), -b * Math.cos(t)])
  }
  return points
}

const pathOf = (points) => points.map(([x, y], i) => `${i ? 'L' : 'M'}${f(x)} ${f(y)}`).join('')

/** The cord on its own: a lead in, three coils, a lead out and the dot. Origin at the lead's left end. */
function cord({ loops = 3, a = 40, b = 100, lead = 50, stroke = 34, dot = 26 } = {}) {
  const pts = coils({ loops, a, b })
  const x0 = pts[0][0]
  const shifted = pts.map(([x, y]) => [x - x0 + lead, y])
  const end = shifted[shifted.length - 1][0] + lead
  const d = pathOf([[0, b], ...shifted, [end, b]])
  return {
    svg:
      `<path d="${d}" fill="none" stroke="${COLORS.copper}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<circle cx="${f(end)}" cy="${b}" r="${dot}" fill="${COLORS.signal}"/>`,
    left: -stroke / 2,
    right: end + dot,
    top: -b - stroke / 2,
    bottom: b + dot
  }
}

/** The wordmark "coil", drawn as one line like the cord: x-height 100 from y 0 to 100, ascender to -62. */
function wordmark(color, stroke = 22) {
  const r = 50 - stroke / 2
  const k = Math.SQRT1_2 * r
  const c = `M${f(50 + k)} ${f(50 - k)}A${f(r)} ${f(r)} 0 1 0 ${f(50 + k)} ${f(50 + k)}`
  const ox = 168
  const o = `M${f(ox + r)} 50A${f(r)} ${f(r)} 0 1 0 ${f(ox - r)} 50A${f(r)} ${f(r)} 0 1 0 ${f(ox + r)} 50Z`
  const ix = ox + 50 + 30 + stroke / 2
  const i = `M${f(ix)} ${f(stroke / 2)}V${f(100 - stroke / 2)}`
  const lx = ix + stroke + 30
  const l = `M${f(lx)} ${f(-62 + stroke / 2)}V${f(100 - stroke / 2)}`
  return {
    svg:
      `<path d="${c}${o}${i}${l}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<circle cx="${f(ix)}" cy="-36" r="${f(stroke * 0.68)}" fill="${color}"/>`,
    width: lx + stroke / 2,
    top: -62
  }
}

const svgDoc = (viewBox, body, label = 'Coil') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" role="img" aria-label="${label}">${body}</svg>\n`

function box(left, top, right, bottom, pad) {
  return `${f(left - pad)} ${f(top - pad)} ${f(right - left + 2 * pad)} ${f(bottom - top + 2 * pad)}`
}

function mark() {
  const c = cord()
  return svgDoc(box(c.left, c.top, c.right, c.bottom, 8), c.svg)
}

/** Cord and wordmark side by side, the word sitting on the cord's line. `ink` colours the word. */
function logo(ink) {
  const c = cord()
  const w = wordmark(ink)
  const scale = 1.7
  const x = c.right + 70
  const y = 100 - 100 * scale
  const top = Math.min(c.top, y + w.top * scale)
  const right = x + w.width * scale
  const body = `${c.svg}<g transform="translate(${f(x)} ${f(y)}) scale(${scale})">${w.svg}</g>`
  return svgDoc(box(c.left, top, right, c.bottom, 8), body)
}

/** The app icon: two coils on an ink tile, the cable coming in from beyond the tile's left edge. */
function icon() {
  const a = 54
  const b = 170
  const stroke = 80
  const dot = 58
  const tail = 30
  const pts = coils({ loops: 2, a, b })
  const endX = pts[pts.length - 1][0]
  const dx = 890 - dot - tail - endX
  const cy = 512
  const moved = pts.map(([x, y]) => [x + dx, y + cy])
  const dotX = endX + dx + tail
  const d = pathOf([[0, cy + b], ...moved, [dotX, cy + b]])
  const tile = 'x="32" y="32" width="960" height="960" rx="216"'
  const body =
    `<defs><clipPath id="tile"><rect ${tile}/></clipPath></defs>` +
    `<rect ${tile} fill="${COLORS.ink}"/>` +
    `<path clip-path="url(#tile)" d="${d}" fill="none" stroke="${COLORS.copper}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="${f(dotX)}" cy="${cy + b}" r="${dot}" fill="${COLORS.signal}"/>` +
    `<rect x="36" y="36" width="952" height="952" rx="212" fill="none" stroke="${COLORS.slate}" stroke-width="8"/>`
  return svgDoc('0 0 1024 1024', body)
}

/** An .ico holding PNG images, which Windows has read since Vista. */
function ico(pngs) {
  const header = Buffer.alloc(6 + 16 * pngs.length)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(pngs.length, 4)
  let offset = header.length
  pngs.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i
    header.writeUInt8(size >= 256 ? 0 : size, at)
    header.writeUInt8(size >= 256 ? 0 : size, at + 1)
    header.writeUInt16LE(1, at + 4)
    header.writeUInt16LE(32, at + 6)
    header.writeUInt32LE(data.length, at + 8)
    header.writeUInt32LE(offset, at + 12)
    offset += data.length
  })
  return Buffer.concat([header, ...pngs.map((p) => p.data)])
}

function write(relative, content) {
  const file = join(root, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  console.log('wrote', relative)
}

async function main() {
  const svgs = {
    'docs/brand/mark.svg': mark(),
    'docs/brand/logo-dark.svg': logo(COLORS.paper),
    'docs/brand/logo-light.svg': logo(COLORS.ink),
    'docs/brand/icon.svg': icon(),
    'apps/desktop/public/favicon.svg': icon(),
    'apps/desktop/public/logo.svg': logo(COLORS.paper)
  }
  for (const [file, svg] of Object.entries(svgs)) write(file, svg)

  await app.whenReady()
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } })
  await win.loadURL('about:blank')
  const render = async (svg, size) => {
    const src = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')
    const url = await win.webContents.executeJavaScript(`(async () => {
      const img = new Image()
      img.src = ${JSON.stringify(src)}
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = ${size}
      canvas.getContext('2d').drawImage(img, 0, 0, ${size}, ${size})
      return canvas.toDataURL('image/png')
    })()`)
    return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
  }

  const art = icon()
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const pngs = []
  for (const size of sizes) pngs.push({ size, data: await render(art, size) })
  write('apps/desktop/build/icon.ico', ico(pngs))
  write('apps/desktop/build/icon.png', await render(art, 1024))
  write('apps/desktop/public/icon.png', await render(art, 256))
  write('docs/brand/icon.png', await render(art, 512))
  app.quit()
}

main().catch((err) => {
  console.error(err)
  app.exit(1)
})
