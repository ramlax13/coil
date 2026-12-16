import { useState } from 'react'
import type { CaptureDevices } from '@coil/schema'
import { useStore } from '../store'

const BUTTON =
  'rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50'

interface Props {
  kind: 'video' | 'audio'
  value: unknown
  onChange: (value: string) => void
}

/**
 * Lists the cameras and capture cards, or the audio inputs, of the computer the
 * engine runs on, so a device is chosen by clicking its name instead of typing
 * it exactly. The host does the looking; this fills in the field.
 */
export function DevicePicker({ kind, value, onChange }: Props) {
  const listDevices = useStore((s) => s.listDevices)
  const [found, setFound] = useState<CaptureDevices | null>(null)
  const [looking, setLooking] = useState(false)

  const look = async () => {
    setLooking(true)
    setFound(await listDevices())
    setLooking(false)
  }
  const names = found?.[kind] ?? []
  const what = kind === 'video' ? 'cameras or capture devices' : 'audio inputs'

  return (
    <div className="mt-2 flex flex-col gap-2">
      <div>
        <button type="button" className={BUTTON} disabled={looking} onClick={() => void look()}>
          {looking ? 'Looking…' : found ? 'Look again' : 'Find devices'}
        </button>
      </div>
      {found && !found.supported && (
        <p className="text-xs text-amber-400">
          Devices cannot be listed on this computer yet: camera and screen capture work on Windows only for
          now.
        </p>
      )}
      {found?.supported && names.length === 0 && (
        <p className="text-xs text-slate-400">No {what} were found.</p>
      )}
      {names.length > 0 && (
        <ul className="flex flex-col gap-1" aria-label={`The ${what} on this computer`}>
          {names.map((name) => (
            <li key={name}>
              <button
                type="button"
                aria-pressed={value === name}
                onClick={() => onChange(name)}
                className={`w-full rounded-md border px-2 py-1.5 text-left text-xs ${
                  value === name
                    ? 'border-sky-600 bg-sky-950/40 text-slate-100'
                    : 'border-slate-800 text-slate-300 hover:border-slate-600'
                }`}
              >
                {name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
