import { expect, it } from 'vitest'
import type { EngineSnapshot, OutputHealth } from '@coil/schema'
import { heldOutputs } from './health'
import { diagnosticsReport, headline, outputLabel } from './operations'

const sensitive = 'client-secret-key'
const route = (state: OutputHealth['state']): OutputHealth => ({
  nodeId: sensitive,
  label: sensitive,
  state,
  kind: 'send',
  backupServer: false,
  backupSource: false
})
const workerId = 'egress:' + sensitive
function snapshot(state: OutputHealth['state']): EngineSnapshot {
  return {
    revision: 1,
    status: 'running',
    outputsHeld: true,
    docId: sensitive,
    ingests: [],
    outputs: [route(state)],
    workers: [
      {
        id: workerId,
        label: sensitive,
        kind: 'egress',
        state: 'running',
        since: 100,
        restarts: 2,
        pid: 12345,
        nodeIds: [sensitive],
        stats: { outTimeMs: 19000, driftMs: -932, dropFrames: 2 },
        lastExit: {
          at: 100,
          reason: 'exited',
          code: 1,
          signal: null,
          message: 'rtmp://endpoint/live/' + sensitive
        }
      }
    ],
    nodes: { [sensitive]: { nodeId: sensitive, state: 'running', workerId, detail: sensitive } },
    diagnostics: [{ code: sensitive, message: sensitive, severity: 'warning' }],
    incidents: [
      {
        at: 100,
        severity: 'warning',
        kind: 'worker',
        workerId,
        nodeIds: [sensitive],
        message: 'file C:/' + sensitive
      }
    ]
  }
}

it('reports the switch when the only downstream block is a passive alarm', () => {
  const sample = snapshot('running')
  sample.outputs = []
  sample.nodes.program = {
    nodeId: 'program',
    state: 'degraded',
    selection: { active: 'backup', mainReady: false, backupReady: true, mode: 'auto' }
  }
  expect(headline(sample)).toBe('On backup')
  sample.nodes.program.selection!.backupReady = false
  expect(headline(sample)).toBe('Backup unavailable')
})

it('uses applied destinations even after the editor canvas is cleared', () => {
  const applied = snapshot('held')
  expect(heldOutputs(applied, () => false)).toEqual([sensitive])
  expect(headline(applied)).toBe('Preview')
  applied.outputs!.push({ ...route('running'), nodeId: 'out2' })
  expect(headline(applied)).toBe('Running')
  expect(headline(snapshot('fallback'))).toBe('On fallback')
  expect(headline(snapshot('backup'))).toBe('On backup')
  expect(outputLabel({ ...route('backup'), backupServer: true })).toBe('Backup server')
  expect(headline(snapshot('stalled'))).toBe('Output trouble')
  expect(headline(snapshot('unknown'))).toBe('Status unconfirmed')
  expect(headline(snapshot('sourceFault'))).toBe('Check source')
  expect(outputLabel(route('sourceFault'))).toBe('Check source')
  expect(outputLabel(route('impaired'))).toBe('Below real time')
  const noBackup = snapshot('running')
  noBackup.nodes.take = {
    nodeId: 'take',
    state: 'running',
    selection: { active: 'main', mode: 'auto', mainReady: true, backupReady: false }
  }
  expect(headline(noBackup)).toBe('Backup unavailable')
})

it('correlates measurements by number while excluding every free-form string and process id', () => {
  const report = diagnosticsReport(snapshot('running'), true)
  expect(JSON.stringify(report)).not.toContain(sensitive)
  expect(JSON.stringify(report)).not.toContain('rtmp://')
  expect(report.outputs[0]?.worker).toBe(1)
  expect(report.workers[0]).not.toHaveProperty('pid')
  expect(report.workers[0]?.stats?.driftMs).toBe(-932)
  expect(report.incidents[0]).toMatchObject({ kind: 'worker', worker: 1, outputs: [1] })
})
