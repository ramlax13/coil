/**
 * Faults a Stream alarm block watches for. ffmpeg's detection filters say when
 * each begins and ends, as it happens; this reads those lines.
 */
export type AlarmKind = 'black' | 'frozen' | 'silent'

export interface AlarmChange {
  kind: AlarmKind
  /** True when the fault has begun, false when it is over. */
  active: boolean
}

/**
 * The detectors for these faults were started afresh, so whatever they had found is void. This
 * happens when the stream changes format under the watcher, as it does when a source goes away and
 * the hub's stand-in takes over, or comes back: ffmpeg rebuilds the filter chain, and the new
 * detectors never say that what the old ones saw is over (measured: an alarm then stayed raised for
 * good). A fault that is still there is found again within its own time.
 */
export interface AlarmReset {
  reset: AlarmKind[]
}

// As printed at `-loglevel info` (measured with ffmpeg 8.0):
//   [Parsed_metadata_1 @ …] lavfi.black_start=4          (blackdetect itself only reports afterwards)
//   [Parsed_metadata_2 @ …] lavfi.black_end=8
//   [freezedetect @ …] lavfi.freezedetect.freeze_start: 4
//   [freezedetect @ …] lavfi.freezedetect.freeze_end: 8
//   [silencedetect @ …] silence_start: 6
//   [silencedetect @ …] silence_end: 11.000021 | silence_duration: 5.000021
const PATTERNS: [RegExp, AlarmChange][] = [
  [/lavfi\.black_start=/, { kind: 'black', active: true }],
  [/lavfi\.black_end=/, { kind: 'black', active: false }],
  [/freezedetect\.freeze_start:/, { kind: 'frozen', active: true }],
  [/freezedetect\.freeze_end:/, { kind: 'frozen', active: false }],
  [/\bsilence_start:/, { kind: 'silent', active: true }],
  [/\bsilence_end:/, { kind: 'silent', active: false }]
]

//   [vf#0:0 @ …] Reconfiguring filter graph because video parameters changed to yuv420p(…), 640x360
//   [af#0:1 @ …] Reconfiguring filter graph because audio parameters changed to …
const RECONFIGURED = /Reconfiguring filter graph because (video|audio) parameters changed/

/** What one line of the watcher's log says about a fault, if anything. */
export function parseAlarmLine(line: string): AlarmChange | AlarmReset | null {
  for (const [pattern, change] of PATTERNS) if (pattern.test(line)) return change
  const rebuilt = RECONFIGURED.exec(line)
  if (rebuilt) return { reset: rebuilt[1] === 'video' ? ['black', 'frozen'] : ['silent'] }
  return null
}

/** blackdetect marks the very first black frame even when d= is several seconds. Only act
 * after the requested time with the decoder still advancing. A brief dip, filter rebuild or
 * worker restart cancels the pending alarm. No wall-clock timers can outlive the process. */
export class BlackHold {
  private due: number | undefined
  constructor(private readonly timing: { blackAfterSec: number; frozenAfterSec: number }) {}

  read(change: AlarmChange | AlarmReset, now: number): AlarmChange | AlarmReset | null {
    if ('reset' in change) {
      if (change.reset.includes('black')) this.reset()
    } else if (change.kind === 'black') {
      if (change.active) {
        this.due ??= now + this.timing.blackAfterSec * 1000
        return null
      }
      this.reset()
    } else if (
      change.kind === 'frozen' &&
      change.active &&
      this.due !== undefined &&
      this.timing.frozenAfterSec >= this.timing.blackAfterSec
    ) {
      // The same black interval can wake the freeze detector one progress tick earlier.
      return null
    }
    return change
  }

  advance(now: number): AlarmChange | null {
    if (this.due === undefined || now < this.due) return null
    this.reset()
    return { kind: 'black', active: true }
  }

  reset() {
    this.due = undefined
  }
}

const NAMES: Record<AlarmKind, string> = {
  black: 'Black picture',
  frozen: 'Frozen picture',
  silent: 'No sound'
}

/** The faults to show, most telling first. A black picture is also a frozen one; saying both adds nothing. */
export function activeAlarms(active: ReadonlySet<AlarmKind>): AlarmKind[] {
  return (['black', 'frozen', 'silent'] as const).filter(
    (kind) => active.has(kind) && !(kind === 'frozen' && active.has('black'))
  )
}

/** One line for the block: `Black picture · No sound`. */
export const describeAlarms = (active: ReadonlySet<AlarmKind>): string =>
  activeAlarms(active)
    .map((kind) => NAMES[kind])
    .join(' · ')

export const alarmName = (kind: AlarmKind): string => NAMES[kind].toLowerCase()
