import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { EngineEventSchema } from '@coil/schema'
import type { EngineSnapshot } from '@coil/schema'
import { LineSplitter } from '../src/supervisor/progress'
import { isAlive, Platform, tempDir, waitFor } from './harness'

it('keeps sending through a partial save or missing watched file, then applies the next good edit', async () => {
  const tmp = tempDir('watch')
  const platform = await Platform.start(tmp.dir)
  const file = join(tmp.dir, 'show.json')
  const write = (ids: string[]) =>
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        id: 'watch',
        nodes: [
          { id: 'bars', type: 'input.testPattern', config: { width: 320, height: 180 } },
          ...ids.map((id) => ({ id, type: 'output.rtmp', config: { url: platform.server() + '/' + id } }))
        ],
        edges: ids.map((id) => ({ id, source: 'bars', target: id }))
      })
    )
  write(['first'])
  const run = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      'packages/engine/src/cli.ts',
      'run',
      file,
      '--watch',
      '--json',
      '--state-dir',
      join(tmp.dir, 'state'),
      '--duration',
      '20'
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const closed = new Promise<number | null>((resolve) => run.once('close', resolve))
  const events: EngineSnapshot[] = []
  const alerts: string[] = []
  let stderr = ''
  run.stderr.on('data', (b: Buffer) => {
    stderr += b.toString()
  })
  const lines = new LineSplitter((line) => {
    const event = EngineEventSchema.parse(JSON.parse(line))
    if (event.type === 'snapshot') events.push(event.snapshot)
    if (event.type === 'alert') alerts.push(event.message)
  })
  run.stdout.on('data', (b: Buffer) => lines.push(b))
  try {
    const live = (id: string) =>
      events.at(-1)?.workers.find((w) => w.id === 'egress:' + id && w.state === 'running')
    await waitFor('first output', async () => !!live('first') && (await platform.receiving('first')), 12000)
    const original = live('first')!
    const bytes = await platform.bytes('first')
    const fragment = randomUUID()
    writeFileSync(file, '{"unfinished":"' + fragment)
    const rejected = () => alerts.filter((a) => a.includes('update failed')).length
    await waitFor('invalid save refused', () => rejected() >= 1, 4000)
    const beforeDelete = rejected()
    unlinkSync(file)
    await waitFor('missing file reported', () => rejected() > beforeDelete, 4000)
    expect(await platform.bytes('first')).toBeGreaterThan(bytes)
    write(['first', 'second'])
    await waitFor(
      'next good edit',
      async () => !!live('second') && (await platform.receiving('second')),
      8000
    )
    expect(live('first')).toMatchObject({ pid: original.pid, restarts: 0 })
    expect(await closed, stderr).toBe(0)
    expect(isAlive(original.pid)).toBe(false)
    expect(stderr + JSON.stringify(alerts)).not.toContain(fragment)
  } finally {
    // Let the CLI's own duration expire so that even a failed assertion leaves no orphan workers.
    await closed
    await platform.down()
    tmp.cleanup()
  }
}, 50_000)
