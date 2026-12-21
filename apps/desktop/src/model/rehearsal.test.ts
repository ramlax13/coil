import { expect, it } from 'vitest'
import { getBlock } from '@coil/blocks'
import { fromDoc, toDoc } from './doc'
import { isRehearsal, rehearsalDoc } from './rehearsal'

it('offers a synthetic rehearsal with only a passive alarm downstream', () => {
  const demo = rehearsalDoc()
  expect(isRehearsal(demo)).toBe(true)
  expect(demo.nodes.map((n) => n.data.blockType)).toEqual([
    'input.testPattern',
    'process.encode',
    'input.testPattern',
    'switch.failover',
    'output.alarm'
  ])
  expect(getBlock('output.alarm')?.passive).toBe(true)
  expect(JSON.stringify(toDoc(demo))).not.toMatch(/\$secret|:\/\//)
  demo.nodes[0]!.position.x += 24
  const loaded = fromDoc(toDoc(demo))
  expect(loaded.ok && isRehearsal(loaded.doc)).toBe(true)
})

it('withdraws rehearsal controls when a lookalike document changes the output, route or source', () => {
  const demo = rehearsalDoc()
  const changed = rehearsalDoc()
  changed.nodes.at(-1)!.data.blockType = 'output.udp'
  expect(isRehearsal(changed)).toBe(false)
  const withDestination = rehearsalDoc()
  withDestination.nodes.push(changed.nodes.at(-1)!)
  expect(isRehearsal(withDestination)).toBe(false)
  const rerouted = rehearsalDoc()
  rerouted.edges[1]!.targetHandle = 'backup'
  expect(isRehearsal(rerouted)).toBe(false)
  const edited = rehearsalDoc()
  edited.nodes[0]!.data.config.pattern = 'black'
  expect(isRehearsal(edited)).toBe(false)
  expect(isRehearsal(demo)).toBe(true)
})
