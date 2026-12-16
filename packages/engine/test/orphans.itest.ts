import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { binaries, isAlive, newEngine, sleep, tempDir, waitFor } from './harness'

/**
 * Design §5.2: if the app or the OS dies, ffmpeg and the hub are left running
 * with nobody supervising them. The next launch must clean them up, and must
 * not kill an unrelated process that happens to have inherited a recorded pid.
 * This exercises the real OS process query, which the unit tests fake.
 */
describe('orphan reaping on startup', () => {
  const tmp = tempDir('orphans')
  const strays: number[] = []
  afterAll(() => {
    for (const pid of strays) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone, which is what we want.
      }
    }
    tmp.cleanup()
  })

  /** An ffmpeg that runs until killed, like a worker whose engine has died. */
  const strayFfmpeg = (): { pid: number; startedAt: number } => {
    const proc = spawn(
      binaries.ffmpeg!,
      ['-hide_banner', '-loglevel', 'quiet', '-re', '-f', 'lavfi', '-i', 'anullsrc', '-f', 'null', '-'],
      {
        stdio: 'ignore',
        windowsHide: true
      }
    )
    strays.push(proc.pid!)
    return { pid: proc.pid!, startedAt: Date.now() }
  }

  it('kills processes recorded by a previous run, and nothing else', async () => {
    const stateDir = join(tmp.dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const orphan = strayFfmpeg()
    const lookalike = strayFfmpeg() // same program, but the pidfile remembers a different start time
    const bystander = strayFfmpeg() // not recorded at all
    await sleep(500)
    writeFileSync(
      join(stateDir, 'children.json'),
      JSON.stringify([
        { pid: orphan.pid, startedAt: orphan.startedAt, binary: binaries.ffmpeg },
        { pid: lookalike.pid, startedAt: lookalike.startedAt - 3_600_000, binary: binaries.ffmpeg },
        { pid: process.pid, startedAt: Date.now(), binary: binaries.ffmpeg }, // a recycled pid now owned by another program
        { pid: 999_999, startedAt: Date.now(), binary: binaries.ffmpeg } // long gone
      ])
    )

    const engine = newEngine(stateDir)
    expect(await engine.init()).toBe(1)
    await waitFor('orphan to die', () => !isAlive(orphan.pid), 5000, 50)
    expect(isAlive(lookalike.pid)).toBe(true)
    expect(isAlive(bystander.pid)).toBe(true)
    expect(isAlive(process.pid)).toBe(true)
    await engine.shutdown()
  })
})
