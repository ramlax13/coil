import { useEffect, useRef, useState } from 'react'
import { nameOf } from '../model/doc'
import type { AudioLevels, PreviewStatus } from '@coil/schema'
import { formatLevel, meterFraction } from '../model/health'
import { useStore } from '../store'

const SECTION = 'border-t border-slate-800 px-4 py-4'
const HEADING = 'text-[11px] font-semibold tracking-wider text-slate-500 uppercase'

/** How long a meter's peak marker stays where the loudest recent moment put it. */
const PEAK_HOLD_MS = 1500
/** With no reading for this long the sound has stopped arriving, and the meters should say so. */
const LEVELS_STALE_MS = 1000

const CHANNEL_NAMES = ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', '7', '8']

interface Held {
  db: number
  at: number
}

/**
 * Live picture and audio meters for one block. The picture and the numbers are
 * measured by the engine and streamed here; nothing is decoded in the page, so
 * what is shown does not depend on which codecs the browser can play.
 */
export function MonitorSection({ nodeId }: { nodeId: string }) {
  const on = useStore((s) => s.monitorOn)
  const setOn = useStore((s) => s.setMonitorOn)
  return (
    <section className={SECTION}>
      <div className="mb-2.5 flex items-center justify-between">
        <h3 className={HEADING}>Monitor</h3>
        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-400">
          <input
            type="checkbox"
            checked={on}
            onChange={(e) => setOn(e.target.checked)}
            className="h-3.5 w-3.5 accent-sky-500"
          />
          Live preview
        </label>
      </div>
      {on ? (
        <Preview key={nodeId} nodeId={nodeId} />
      ) : (
        <p className="text-xs text-slate-500">Turn on to see and measure this block's stream.</p>
      )}
    </section>
  )
}

function Preview({ nodeId }: { nodeId: string }) {
  const preview = useStore((s) => s.preview)
  const nodes = useStore((s) => s.nodes)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [status, setStatus] = useState<PreviewStatus>({ state: 'starting' })
  const [levels, setLevels] = useState<AudioLevels | null>(null)
  const [levelsAt, setLevelsAt] = useState(0)
  const held = useRef<Held[]>([])
  const [, setTick] = useState(0)

  useEffect(() => {
    let closed = false
    let drawing = false
    const close = preview(nodeId, {
      frame: (jpeg) => {
        // Decoding is asynchronous: if the last picture is still being drawn, skip this one.
        if (drawing || closed) return
        drawing = true
        createImageBitmap(new Blob([jpeg as BlobPart], { type: 'image/jpeg' }))
          .then((bitmap) => {
            const el = canvas.current
            if (el && !closed) {
              if (el.width !== bitmap.width || el.height !== bitmap.height) {
                el.width = bitmap.width
                el.height = bitmap.height
              }
              el.getContext('2d')?.drawImage(bitmap, 0, 0)
            }
            bitmap.close()
          })
          .catch(() => {})
          .finally(() => (drawing = false))
      },
      levels: (next) => {
        const now = Date.now()
        held.current = next.peaks.map((db, i) => {
          const before = held.current[i]
          const value = db ?? -Infinity
          return before && now - before.at < PEAK_HOLD_MS && before.db >= value
            ? before
            : { db: value, at: now }
        })
        setLevels(next)
        setLevelsAt(now)
      },
      status: setStatus
    })
    // Lets held peaks and stale readings expire even when no new reading arrives.
    const timer = setInterval(() => setTick((t) => t + 1), 500)
    return () => {
      closed = true
      clearInterval(timer)
      close()
    }
  }, [nodeId, preview])

  const live = status.state === 'live'
  const fresh = live && levels !== null && Date.now() - levelsAt < LEVELS_STALE_MS
  const shown = status.shows ? nodes.find((n) => n.id === status.shows) : undefined
  const shownLabel = shown ? nameOf(shown, status.shows) : status.shows

  return (
    <div className="flex flex-col gap-2.5">
      <div className="relative aspect-video overflow-hidden rounded-md border border-slate-800 bg-black">
        <canvas
          ref={canvas}
          aria-label="Live preview"
          className={`h-full w-full object-contain ${live ? '' : 'opacity-30'}`}
        />
        {!live && (
          <div className="absolute inset-0 flex items-center justify-center p-3 text-center text-xs text-slate-300">
            {status.detail ?? (status.state === 'starting' ? 'Connecting…' : 'No preview')}
          </div>
        )}
        {live && (
          <span className="absolute top-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-emerald-300">
            LIVE
          </span>
        )}
      </div>
      {status.shows && (
        <p className="text-xs text-slate-500">
          Showing the stream at <span className="text-slate-300">{shownLabel}</span> (
          <span className="font-mono">{status.shows}</span>), which carries this block's result.
        </p>
      )}
      {live && (
        <div className="flex flex-col gap-1.5" aria-label="Audio meters">
          {fresh && levels.peaks.length > 0 ? (
            <>
              {levels.peaks.map((db, i) => (
                <Meter key={i} name={CHANNEL_NAMES[i] ?? String(i + 1)} db={db} hold={held.current[i]?.db} />
              ))}
              <Scale />
              <dl className="mt-1 grid grid-cols-3 gap-2 text-center text-xs">
                <Loudness label="Momentary" value={levels.momentary} />
                <Loudness label="Short-term" value={levels.shortTerm} />
                <Loudness label="Integrated" value={levels.integrated} />
              </dl>
            </>
          ) : (
            <p className="text-xs text-slate-500">No sound in this stream.</p>
          )}
        </div>
      )}
    </div>
  )
}

/** One channel: a bar for the current true peak and a marker for the highest recent one. */
function Meter({ name, db, hold }: { name: string; db: number | null; hold: number | undefined }) {
  const level = meterFraction(db)
  const peak = meterFraction(hold === undefined || hold === -Infinity ? null : hold)
  const clipping = hold !== undefined && hold > -1
  return (
    <div className="flex items-center gap-2 text-[10px] text-slate-400">
      <span className="w-5 shrink-0 font-mono">{name}</span>
      <div
        role="meter"
        aria-label={`${name} peak level`}
        aria-valuemin={-60}
        aria-valuemax={0}
        aria-valuenow={db ?? -60}
        className="relative h-2.5 flex-1 overflow-hidden rounded-sm bg-[linear-gradient(to_right,#10b981_0%,#10b981_70%,#f59e0b_70%,#f59e0b_90%,#ef4444_90%)]"
      >
        {/* The bar is the coloured scale with its unlit part covered. */}
        <div className="absolute inset-y-0 right-0 bg-slate-800" style={{ width: `${(1 - level) * 100}%` }} />
        {peak > 0 && (
          <div className="absolute inset-y-0 w-0.5 bg-white" style={{ left: `calc(${peak * 100}% - 1px)` }} />
        )}
      </div>
      <span className={`w-10 shrink-0 text-right font-mono ${clipping ? 'text-red-400' : 'text-slate-300'}`}>
        {formatLevel(db)}
      </span>
    </div>
  )
}

function Scale() {
  return (
    <div className="flex items-center gap-2 text-[9px] text-slate-600">
      <span className="w-5 shrink-0" />
      <div className="relative h-3 flex-1">
        {[-60, -48, -36, -24, -18, -12, -6, 0].map((db) => (
          <span
            key={db}
            className="absolute -translate-x-1/2 font-mono"
            style={{ left: `${meterFraction(db) * 100}%` }}
          >
            {db === 0 ? '0' : -db}
          </span>
        ))}
      </div>
      <span className="w-10 shrink-0 text-right">dBTP</span>
    </div>
  )
}

function Loudness({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="rounded-md border border-slate-800 bg-slate-900/60 px-1.5 py-1.5">
      <dt className="text-[10px] text-slate-500">{label}</dt>
      <dd className="font-mono text-sm text-slate-100">
        {formatLevel(value)}
        <span className="ml-1 text-[10px] text-slate-500">LUFS</span>
      </dd>
    </div>
  )
}
