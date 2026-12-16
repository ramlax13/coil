#!/usr/bin/env node
// Downloads the pinned MediaMTX build for this platform into .binaries/ and
// verifies it against the SHA-256 recorded in manifest.json. Nothing is
// extracted or executed unless the checksum matches.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')
const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'))

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

async function fetchMediamtx() {
  const spec = manifest.mediamtx
  const key = `${process.platform}-${process.arch}`
  const asset = spec.assets[key]
  if (!asset) throw new Error(`No pinned MediaMTX build for ${key}. Set COIL_MEDIAMTX to your own binary.`)

  const destDir = join(repoRoot, '.binaries', 'mediamtx', spec.version)
  const exe = join(destDir, spec.executable[process.platform] ?? spec.executable.default)
  const stamp = join(destDir, '.sha256')
  if (existsSync(exe) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === asset.sha256) {
    console.log(`mediamtx ${spec.version} already present: ${exe}`)
    return exe
  }

  const url = spec.baseUrl + asset.file
  console.log(`downloading ${url}`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`)
  const body = Buffer.from(await res.arrayBuffer())

  const actual = sha256(body)
  if (actual !== asset.sha256) {
    throw new Error(`checksum mismatch for ${asset.file}\n  expected ${asset.sha256}\n  actual   ${actual}`)
  }
  console.log(`checksum ok (${(body.length / 1e6).toFixed(1)} MB)`)

  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  const archive = join(destDir, asset.file)
  writeFileSync(archive, body)
  // Windows ships bsdtar, which reads zip. Name it by full path: a GNU tar
  // earlier on PATH (Git Bash) cannot.
  const tarBin =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
  const tar = spawnSync(tarBin, ['-xf', asset.file], { cwd: destDir, stdio: 'inherit' })
  if (tar.status !== 0) throw new Error(`extracting the archive failed (${tarBin})`)
  rmSync(archive)
  if (!existsSync(exe)) throw new Error(`archive did not contain ${exe}`)
  const tmp = stamp + '.tmp'
  writeFileSync(tmp, asset.sha256 + '\n')
  renameSync(tmp, stamp)
  console.log(`mediamtx ${spec.version} ready: ${exe}`)
  return exe
}

fetchMediamtx().catch((err) => {
  console.error(String(err.message ?? err))
  process.exit(1)
})
