import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { defaultStateDir, followLauncher } from './binaries'

describe('where the engine keeps its files', () => {
  // On macOS the folder is under the home directory, which a test cannot point elsewhere.
  it.skipIf(process.platform === 'darwin')('is a folder named coil, outside the project', () => {
    const local = resolve('somewhere')
    expect(defaultStateDir({ LOCALAPPDATA: local, XDG_STATE_HOME: local })).toBe(
      join(local, 'coil', 'engine')
    )
  })

  it('is the folder COIL_STATE_DIR names, when it is set', () => {
    const mine = resolve('mine')
    expect(defaultStateDir({ COIL_STATE_DIR: mine })).toBe(mine)
  })
})

// Chocolatey exists on Windows only, and so do the paths its launchers print.
describe.runIf(process.platform === 'win32')('a program installed with Chocolatey', () => {
  let root: string
  let launcher: string
  let real: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'coil choco-'))
    launcher = join(root, 'bin', 'ffmpeg.exe')
    real = join(root, 'lib', 'ffmpeg', 'tools', 'ffmpeg', 'bin', 'ffmpeg.exe')
    mkdirSync(join(real, '..'), { recursive: true })
    mkdirSync(join(root, 'bin'))
    for (const file of [launcher, real, join(root, 'choco.exe')]) writeFileSync(file, '')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('is run directly, not through the launcher: killing the launcher would leave it running', () => {
    const says = `[shim]: would run\r\n  launcher: ${launcher}\r\n  path to executable: ${real}\r\n  arguments:`
    expect(followLauncher(launcher, () => says)).toBe(real)
  })

  it('is run through the launcher when that does not name a program that exists', () => {
    expect(followLauncher(launcher, () => '')).toBe(launcher)
    expect(followLauncher(launcher, () => `path: ${join(root, 'gone', 'ffmpeg.exe')}`)).toBe(launcher)
  })

  it('is the only kind that is asked anything', () => {
    const ask = () => {
      throw new Error('asked')
    }
    expect(followLauncher(real, ask)).toBe(real)
  })
})
