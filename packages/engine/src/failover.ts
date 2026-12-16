import type { SwitchPlan } from '@coil/schema'

/** Which source a Backup switch is on, and what it is counting towards. */
export interface SwitchState {
  active: 'main' | 'backup'
  /** When it went to `active` (epoch ms). */
  since: number
  /** While on main: when main was first seen to be gone. */
  mainLostAt?: number
  /** While on backup: when main was first seen to be back. */
  mainBackAt?: number
}

export type SwitchReason = 'main-lost' | 'main-back' | 'backup-lost' | 'held'

export interface SwitchStep {
  state: SwitchState
  /** Present when this step changed source. */
  switched?: SwitchReason
}

export const initialSwitch = (now: number): SwitchState => ({ active: 'main', since: now })

type Rule = Pick<SwitchPlan, 'mode' | 'switchAfterSec' | 'returnAfterSec'>

/**
 * One look at a switch: given whether each source has a real publisher right now, where should it
 * be? Pure, so the timing rules can be tested without a clock or a hub.
 *
 * - A source is only left after it has been gone for `switchAfterSec`: a one-second hiccup is not
 *   worth a switch, which itself costs viewers a second or two of slate.
 * - Main is only returned to after it has been back for `returnAfterSec`: an encoder that keeps
 *   reconnecting would otherwise drag the stream back and forth with it.
 * - The backup is only switched to if it is actually there, and is left at once if it goes while
 *   main is available.
 */
export function stepSwitch(
  prev: SwitchState,
  rule: Rule,
  mainOnline: boolean,
  backupOnline: boolean,
  now: number
): SwitchStep {
  const go = (active: 'main' | 'backup', switched: SwitchReason): SwitchStep => ({
    state: { active, since: now },
    switched
  })
  if (rule.mode !== 'auto') {
    return prev.active === rule.mode
      ? { state: { active: prev.active, since: prev.since } }
      : go(rule.mode, 'held')
  }
  if (prev.active === 'main') {
    if (mainOnline) return { state: { active: 'main', since: prev.since } }
    const mainLostAt = prev.mainLostAt ?? now
    if (backupOnline && now - mainLostAt >= rule.switchAfterSec * 1000) return go('backup', 'main-lost')
    return { state: { active: 'main', since: prev.since, mainLostAt } }
  }
  if (!mainOnline) return { state: { active: 'backup', since: prev.since } }
  if (!backupOnline) return go('main', 'backup-lost')
  const mainBackAt = prev.mainBackAt ?? now
  if (now - mainBackAt >= rule.returnAfterSec * 1000) return go('main', 'main-back')
  return { state: { active: 'backup', since: prev.since, mainBackAt } }
}

/** How many times in a row a destination may fail before the other one is tried. */
export const FAILURES_BEFORE_OTHER_DESTINATION = 2

/**
 * For an output with a backup destination: which one to try, given how many times in a row it has
 * failed. Two tries at the main one, two at the backup, two at main again, and so on. After a run
 * that worked the count starts over, so a destination that drops later is retried on main first.
 */
export const useBackupDestination = (failures: number): boolean =>
  Math.floor(failures / FAILURES_BEFORE_OTHER_DESTINATION) % 2 === 1

const seconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000))

/** One line for the block on the canvas: where the switch is and what, if anything, it is waiting for. */
export function describeSwitch(
  state: SwitchState,
  rule: Rule,
  mainOnline: boolean,
  backupOnline: boolean,
  now: number,
  /** What is wrong with a main source that is connected but unusable, e.g. "black picture". */
  mainFault?: string
): string {
  if (rule.mode !== 'auto') return `Held on the ${state.active} source`
  const lost = mainFault ? `Main has a fault (${mainFault})` : 'Main lost'
  if (state.active === 'main') {
    if (mainOnline) return backupOnline ? 'On main · backup ready' : 'On main · backup not connected'
    if (!backupOnline) return `${lost} · backup not connected either`
    const left = rule.switchAfterSec * 1000 - (now - (state.mainLostAt ?? now))
    return left > 0 ? `${lost} · switching to backup in ${seconds(left)} s` : `${lost} · switching to backup`
  }
  if (!mainOnline)
    return mainFault ? `On backup · main has a fault (${mainFault})` : 'On backup · main is away'
  const left = rule.returnAfterSec * 1000 - (now - (state.mainBackAt ?? now))
  return `On backup · main is back, returning in ${seconds(left)} s`
}

export const SWITCH_MESSAGES: Record<SwitchReason, string> = {
  'main-lost': 'the main source was lost; now using the backup',
  'main-back': 'the main source is back and steady; returned to it',
  'backup-lost': 'the backup source was lost and main is available; returned to main',
  held: 'source changed by its setting'
}
