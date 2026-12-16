import { describe, expect, it } from 'vitest'
import { describeSwitch, initialSwitch, stepSwitch } from './failover'
import type { SwitchState } from './failover'

const auto: Parameters<typeof stepSwitch>[1] = { mode: 'auto', switchAfterSec: 3, returnAfterSec: 10 }
const T0 = 1_000_000

/** Run a switch through a timeline of [seconds, mainOnline, backupOnline], returning what happened when. */
function run(timeline: [number, boolean, boolean][], rule = auto, from: SwitchState = initialSwitch(T0)) {
  let state = from
  const events: string[] = []
  for (const [at, main, backup] of timeline) {
    const step = stepSwitch(state, rule, main, backup, T0 + at * 1000)
    state = step.state
    if (step.switched) events.push(`${at}s ${state.active} (${step.switched})`)
  }
  return { state, events }
}

describe('a Backup switch', () => {
  it('stays on main while main is there', () => {
    expect(
      run([
        [0, true, true],
        [60, true, true],
        [61, true, false]
      ]).events
    ).toEqual([])
  })

  it('goes to the backup only after main has been gone for the set time', () => {
    const { events } = run([
      [0, true, true],
      [1, false, true],
      [2, false, true],
      [3, false, true],
      [4, false, true],
      [5, false, true]
    ])
    // Lost at 1 s, so three seconds gone is at 4 s.
    expect(events).toEqual(['4s backup (main-lost)'])
  })

  it('ignores a hiccup shorter than that, and starts counting afresh at the next one', () => {
    const { events } = run([
      [0, true, true],
      [1, false, true],
      [3, true, true],
      [4, false, true],
      [6, false, true],
      [7, false, true]
    ])
    expect(events).toEqual(['7s backup (main-lost)'])
  })

  it('does not switch to a backup that is not there, and switches the moment it is', () => {
    const { events } = run([
      [0, false, false],
      [10, false, false],
      [11, false, true]
    ])
    expect(events).toEqual(['11s backup (main-lost)'])
  })

  it('returns to main only once main has been back and steady for the set time', () => {
    const onBackup: SwitchState = { active: 'backup', since: T0 }
    const { events } = run(
      [
        [0, false, true],
        [5, true, true],
        [9, true, true],
        // Main drops again before ten steady seconds: the count starts over.
        [10, false, true],
        [12, true, true],
        [21, true, true],
        [22, true, true]
      ],
      auto,
      onBackup
    )
    expect(events).toEqual(['22s main (main-back)'])
  })

  it('leaves a failed backup at once when main is available, without waiting to be sure of main', () => {
    const onBackup: SwitchState = { active: 'backup', since: T0 }
    expect(run([[1, true, false]], auto, onBackup).events).toEqual(['1s main (backup-lost)'])
    // With both gone there is nowhere better to be.
    expect(run([[1, false, false]], auto, onBackup).events).toEqual([])
  })

  it('held on a source, goes there once and stays whatever happens', () => {
    const held = { ...auto, mode: 'backup' as const }
    expect(
      run(
        [
          [0, true, true],
          [1, true, false],
          [2, false, false]
        ],
        held
      ).events
    ).toEqual(['0s backup (held)'])
    // Releasing the hold lets the usual rule decide again: main is fine, so after the return time, back.
    const released = run(
      [
        [0, true, true],
        [10, true, true]
      ],
      auto,
      { active: 'backup', since: T0 }
    )
    expect(released.events).toEqual(['10s main (main-back)'])
  })

  it('says in a line where it is and what it is waiting for', () => {
    const at = (state: SwitchState, main: boolean, backup: boolean, sec: number, rule = auto) =>
      describeSwitch(state, rule, main, backup, T0 + sec * 1000)
    expect(at(initialSwitch(T0), true, true, 0)).toBe('On main · backup ready')
    expect(at(initialSwitch(T0), true, false, 0)).toBe('On main · backup not connected')
    expect(at({ active: 'main', since: T0, mainLostAt: T0 + 1000 }, false, true, 2)).toBe(
      'Main lost · switching to backup in 2 s'
    )
    expect(at(initialSwitch(T0), false, false, 5)).toBe('Main lost · backup not connected either')
    expect(at({ active: 'backup', since: T0 }, false, true, 30)).toBe('On backup · main is away')
    expect(at({ active: 'backup', since: T0, mainBackAt: T0 + 30_000 }, true, true, 33)).toBe(
      'On backup · main is back, returning in 7 s'
    )
    expect(at({ active: 'backup', since: T0 }, true, true, 1, { ...auto, mode: 'backup' })).toBe(
      'Held on the backup source'
    )
  })

  it('says what is wrong with a main source that is connected but unusable', () => {
    // The engine tells the switch such a source is not there, and why.
    const fault = 'black picture'
    const now = T0 + 1000
    expect(
      describeSwitch(
        { active: 'main', since: T0, mainLostAt: T0 },
        { ...auto, switchAfterSec: 0 },
        false,
        true,
        now,
        fault
      )
    ).toBe('Main has a fault (black picture) · switching to backup')
    expect(describeSwitch(initialSwitch(T0), auto, false, false, now, fault)).toBe(
      'Main has a fault (black picture) · backup not connected either'
    )
    expect(describeSwitch({ active: 'backup', since: T0 }, auto, false, true, now, fault)).toBe(
      'On backup · main has a fault (black picture)'
    )
    // And the rule itself needs no change: a faulty main is a main that is not there.
    expect(stepSwitch(initialSwitch(T0), { ...auto, switchAfterSec: 0 }, false, true, now).switched).toBe(
      'main-lost'
    )
  })
})
