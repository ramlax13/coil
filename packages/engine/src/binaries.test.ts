import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultStateDir } from './binaries'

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
