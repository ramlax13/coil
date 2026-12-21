#!/usr/bin/env node
// npm run preview:windows [-- --check]
// Build with the local Electron distribution. No publishing, installer or signing.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import asar from '@electron/asar'

const read = (file) => readFileSync(file, 'utf8')
const json = (file) => JSON.parse(read(file))
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const run = (exe, ...args) => execFileSync(exe, args, { encoding: 'utf8', windowsHide: true }).trimEnd()
const git = (...args) => run('git', ...args)
const app = 'apps/desktop'
const release = join(app, 'release')
const unpacked = join(release, 'win-unpacked')
const { version, license } = json('package.json')
const desktop = json(join(app, 'package.json'))
const lock = json('package-lock.json').packages
const { mediamtx } = json('tools/fetch-binaries/manifest.json')
const asset = mediamtx.assets['win32-x64']
const electron = desktop.build.electronVersion
const check = process.argv[2] === '--check'
const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

function assert(condition, message) {
  if (!condition) throw Error(message)
}

function clean(commit) {
  assert(git('rev-parse', 'HEAD') === commit, 'HEAD changed during the build')
  assert(
    !git('status', '--porcelain', '--untracked-files=no'),
    'Commit tracked changes before making a preview'
  )
  assert(
    !git('ls-files', '--others', '--exclude-standard', '--', 'apps', 'packages', 'tools', 'docs'),
    'Review untracked files in build inputs'
  )
}

function notices(dir) {
  const roots = new Set(['main', 'preload', 'renderer'].flatMap((part) => json(join(dir, part + '.json'))))
  for (const name of ['react', 'react-dom', '@xyflow/react', 'zod', 'tailwindcss']) {
    assert(roots.has('node_modules/' + name), 'Incomplete dependency inventory for ' + name)
  }
  const packages = []
  const text = [
    'Coil desktop dependencies',
    'Electron ' + electron + ' — LICENSE.electron.txt and LICENSES.chromium.html',
    'MediaMTX ' + mediamtx.version + ' — resources/binaries/LICENSE',
    'The FFmpeg and FFprobe command-line tools are supplied separately by the operator.',
    'The following notices cover npm packages used in the application bundles and stylesheet.'
  ]
  for (const root of [...roots].sort()) {
    const entry = lock[root]
    assert(entry?.integrity && !root.includes('..'), 'Missing lockfile entry for ' + root)
    const pkg = json(join(root, 'package.json'))
    assert(entry.version === pkg.version, 'Installed version differs from lockfile for ' + root)
    const files = readdirSync(root)
      .filter((name) => /^(licen[cs]e|notice|copying)(?:[.-].*)?$/i.test(name))
      .sort()
    assert(
      files.some((file) => !/^notice/i.test(file)),
      'Missing licence for ' + root
    )
    const label = pkg.name + '@' + pkg.version
    packages.push({ name: pkg.name, version: pkg.version, license: pkg.license, integrity: entry.integrity })
    for (const file of files) {
      const body = read(join(root, file)).trim()
      assert(body, 'Empty notice for ' + root)
      text.push('='.repeat(72) + '\n' + label + ' / ' + file + '\n\n' + body)
    }
  }
  return { packages, text: text.join('\n\n') + '\n' }
}

function files(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const name = prefix + entry.name
      if (entry.isDirectory()) return files(join(dir, entry.name), name + '/')
      assert(entry.isFile(), 'Unexpected link or special file ' + name)
      return [name]
    })
    .sort()
}

function verifyApp() {
  const archive = join(unpacked, 'resources/app.asar')
  const packaged = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'))
  assert(packaged.name === desktop.name && packaged.version === version, 'Incorrect packaged app version')
  const contents = asar.listPackage(archive).map((path) => path.replaceAll('\\', '/').replace(/^\//, ''))
  const expected = new Set([
    'package.json',
    'out/main/index.js',
    'out/main/engine.js',
    'out/preload/index.cjs',
    'out/renderer/index.html'
  ])
  for (const path of contents) {
    const item = asar.statFile(archive, join(path))
    if (item.files) continue
    assert(!item.link && !item.unpacked, 'Unexpected ASAR link or unpacked file ' + path)
    if (!expected.delete(path)) {
      assert(
        /^out\/(?:main\/chunks\/[\w-]+\.js|renderer\/(?:assets\/[\w-]+\.(?:css|js)|favicon\.svg|icon\.png|logo\.svg))$/.test(
          path
        ),
        'Unexpected ASAR file ' + path
      )
    }
    if (path !== 'package.json') {
      assert(
        asar.extractFile(archive, join(path)).equals(readFileSync(join(app, path))),
        'Stale packaged asset ' + path
      )
    }
  }
  assert(!expected.size, 'Incomplete ASAR')
  const mtx = join('.binaries/mediamtx', mediamtx.version)
  assert(read(join(mtx, '.sha256')).trim() === asset.sha256, 'Run npm run fetch-binaries first')
  assert(
    read(join(unpacked, 'version')).trim() === electron && lock['node_modules/electron'].version === electron,
    'Electron version mismatch'
  )
  const runtime = 'node_modules/electron/dist'
  const names = new Map(
    files(runtime).map((name) => [
      name === 'electron.exe' ? 'Coil.exe' : name === 'LICENSE' ? 'LICENSE.electron.txt' : name,
      join(runtime, name)
    ])
  )
  names.set('resources/app.asar', archive)
  for (const name of ['mediamtx.exe', 'LICENSE']) names.set('resources/binaries/' + name, join(mtx, name))
  const output = files(unpacked)
  assert(output.length === names.size, 'Unexpected file count in win-unpacked')
  for (const name of output) {
    assert(names.has(name), 'Unexpected packaged file ' + name)
    // electron-builder patches the executable with the product name and seven icons.
    if (name !== 'Coil.exe' && name !== 'resources/app.asar') {
      assert(
        digest(join(unpacked, name)) === digest(names.get(name)),
        'Packaged file differs from original ' + name
      )
    }
  }
  return output
}

// Only the two ZIPs and their checksums go in the handoff folder.
function archive(tmp, commit, output, inventory) {
  const id = 'Coil-' + version + '-' + commit.slice(0, 12)
  const name = id + '-win-x64'
  const source = id + '-source'
  const folder = join(tmp, name)
  for (const path of output) {
    const target = join(folder, path)
    mkdirSync(join(target, '..'), { recursive: true })
    copyFileSync(join(unpacked, path), target)
  }
  copyFileSync('LICENSE', join(folder, 'LICENSE'))
  copyFileSync('docs/windows-preview.md', join(folder, 'START-HERE.txt'))
  writeFileSync(join(folder, 'THIRD-PARTY-NOTICES.txt'), inventory.text)
  const record = {
    name: 'Coil',
    version,
    license,
    commit,
    target: 'win32-x64',
    signed: false,
    source: source + '.zip',
    node: process.version,
    electron,
    mediamtx: {
      version: mediamtx.version,
      archiveSha256: asset.sha256,
      executableSha256: digest(join(folder, 'resources/binaries/mediamtx.exe'))
    },
    packages: inventory.packages
  }
  writeFileSync(join(folder, 'build.json'), JSON.stringify(record, null, 2) + '\n')
  const binaryZip = name + '.zip'
  const sourceZip = source + '.zip'
  git('archive', '--format=zip', '--prefix=' + source + '/', '--output=' + join(tmp, sourceZip), commit)
  run(tar, '-a', '-c', '-f', join(tmp, binaryZip), '-C', tmp, name)
  for (const [zip, root, expected] of [
    [sourceZip, source, git('ls-tree', '-r', '--name-only', commit).split('\n')],
    [binaryZip, name, files(folder)]
  ]) {
    const actual = run(tar, '-tf', join(tmp, zip))
      .split(/\r?\n/)
      .filter((entry) => !entry.endsWith('/'))
      .sort()
    assert(
      JSON.stringify(actual) === JSON.stringify(expected.map((file) => root + '/' + file).sort()),
      'Unexpected archive entries in ' + zip
    )
  }
  clean(commit)
  const dest = join(release, 'preview', id)
  mkdirSync(join(release, 'preview'), { recursive: true })
  mkdirSync(dest)
  const sums = [binaryZip, sourceZip]
    .map((file) => {
      copyFileSync(join(tmp, file), join(dest, file))
      return digest(join(dest, file)) + '  ' + file + '\n'
    })
    .join('')
  writeFileSync(join(dest, 'SHA256SUMS.txt'), sums)
  console.log('Unsigned Windows preview in ' + dest + '\n' + sums)
}

assert(process.platform === 'win32' && process.arch === 'x64', 'Use x64 Node.js on Windows')
assert(
  process.env.npm_execpath && process.argv.length === (check ? 3 : 2),
  'Use npm run preview:windows [-- --check]'
)
assert(
  /^[\w.-]+$/.test(version) &&
    version === desktop.version &&
    version === lock[''].version &&
    version === lock[app].version,
  'Version mismatch'
)
const commit = git('rev-parse', 'HEAD')
if (!check) clean(commit)
mkdirSync('.binaries', { recursive: true })
const tmp = mkdtempSync(resolve('.binaries', 'preview-'))
try {
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'package'], {
    env: { ...process.env, COIL_PREVIEW_DIR: tmp },
    stdio: 'inherit',
    windowsHide: true
  })
  const output = verifyApp()
  const inventory = notices(tmp)
  console.log(
    'Verified ' + output.length + ' app files and ' + inventory.packages.length + ' dependency notices.'
  )
  if (!check) archive(tmp, commit, output, inventory)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
