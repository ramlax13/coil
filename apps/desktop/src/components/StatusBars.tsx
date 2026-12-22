import { getBlock } from '@coil/blocks'
import type { WorkerRef } from '@coil/schema'
import { callOf } from '../model/doc'
import { hasChanges, heldOutputs } from '../model/health'
import { useStore } from '../store'
import { isActive } from '../model/operations'
import { appliedCanvas } from '../model/routing'

/**
 * While the pipeline runs with its outputs held: say plainly that nothing is going out, and how to
 * change that. The whole reason to hold outputs is to look first, so there must be no doubt.
 */
export function HoldBar() {
  const nodes = useStore((s) => s.nodes)
  const snapshot = useStore((s) => s.snapshot)
  const applied = useStore(appliedCanvas)
  const connected = useStore((s) => s.connected)
  if (!connected || snapshot?.status !== 'running' || !snapshot.outputsHeld) return null
  const isOutput = (id: string) =>
    getBlock(nodes.find((n) => n.id === id)?.data.blockType ?? '')?.category === 'output'
  const held = heldOutputs(snapshot, isOutput)
  if (held.length === 0) return null
  const sending = snapshot.outputs?.some(isActive) ?? true
  const heldNames = held.map(
    (id) => snapshot.outputs?.find((o) => o.nodeId === id)?.label ?? callOf(nodes, id)
  )
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-emerald-900/60 bg-emerald-950/50 px-4 py-2 text-sm text-emerald-100">
      <span className="font-semibold">{sending ? 'Some outputs are not started.' : 'Preview.'}</span>
      <span>
        {sending
          ? `Held outputs include ${heldNames.join(', ')}.`
          : 'All outputs are held. Nothing is being sent or recorded.'}
      </span>
      <span className="text-emerald-300/80">
        {applied
          ? 'Start an output on its block or start all held outputs above.'
          : 'Apply or undo pending changes before starting outputs.'}
      </span>
    </div>
  )
}

const names = (refs: WorkerRef[]): string => refs.map((r) => r.label).join(', ')

/**
 * While the pipeline is running and the canvas differs from it: exactly what
 * pressing "Apply changes" will do, before it is pressed. This is the point
 * of the reconciling design, so it gets a permanent place on screen.
 */
export function ChangesBar() {
  const status = useStore((s) => s.snapshot?.status ?? 'idle')
  const different = useStore((s) => s.connected && s.snapshot?.docId !== s.meta.id)
  const diff = useStore((s) => s.plan?.diff)
  const nodes = useStore((s) => s.nodes)
  if (status === 'running' && different && !diff)
    return (
      <div
        role="status"
        className="border-b border-amber-900 bg-amber-950/60 px-4 py-2 text-sm text-amber-200"
      >
        Another pipeline is running. Program and Stop still refer to that pipeline.
      </div>
    )
  if (status !== 'running' || !diff || !hasChanges(diff)) return null
  const called = (ids: string[]): string => ids.map((id) => callOf(nodes, id)).join(', ')

  const parts: string[] = []
  if (diff.documentChanged) parts.push('switch to the open pipeline')
  if (diff.start.length) parts.push(`start ${names(diff.start)}`)
  if (diff.restart.length) parts.push(`restart ${names(diff.restart)}`)
  if (diff.stop.length) parts.push(`stop ${names(diff.stop)}`)
  const switches = diff.switches ?? []
  if (switches.length) parts.push(`change how ${called(switches)} chooses its source`)
  const settings = diff.settings ?? []
  if (settings.length) parts.push(`update ${called(settings)}`)
  if (parts.length === 0) parts.push('reconfigure the media hub')

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-sky-900/60 bg-sky-950/60 px-4 py-2 text-sm text-sky-100">
      <span className="font-semibold">Unapplied changes.</span>
      <span>Applying will {parts.join(', ')}.</span>
      {diff.hub.listenersChange ? (
        <span className="text-amber-300">
          The ingest address changes, so every stream reconnects briefly.
        </span>
      ) : diff.interruptedNodeIds.length > 0 ? (
        <span className="text-amber-300">Interrupts: {called(diff.interruptedNodeIds)}.</span>
      ) : switches.length > 0 ? (
        <span className="text-sky-200">
          If that moves a switch to its other source, what reads it restarts; outputs behind an Encoder stay
          connected.
        </span>
      ) : (
        <span className="text-emerald-300">No running worker needs to restart.</span>
      )}
      {diff.unchanged.length > 0 && (
        <span className="text-sky-300/70">{diff.unchanged.length} running untouched.</span>
      )}
    </div>
  )
}

/** Everything standing between the canvas and a working pipeline. Clicking a line selects its block. */
export function DiagnosticsBar() {
  const diagnostics = useStore((s) => s.plan?.diagnostics)
  const select = useStore((s) => s.select)
  const onNodesChange = useStore((s) => s.onNodesChange)
  const nodes = useStore((s) => s.nodes)
  if (!diagnostics || diagnostics.length === 0) return null
  if (!nodes.length && diagnostics.every((d) => d.code === 'graph.empty')) return null

  const focus = (nodeId: string) => {
    onNodesChange(nodes.map((n) => ({ type: 'select' as const, id: n.id, selected: n.id === nodeId })))
    select(nodeId)
  }
  const sorted = [...diagnostics].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1
  )

  return (
    <div className="max-h-36 shrink-0 overflow-y-auto border-t border-slate-800 bg-slate-950 px-4 py-2">
      <ul className="flex flex-col gap-1 text-xs">
        {sorted.map((d, i) => (
          <li key={i} className="flex items-baseline gap-2">
            <span
              className={`w-14 shrink-0 font-semibold ${d.severity === 'error' ? 'text-red-400' : 'text-amber-300'}`}
            >
              {d.severity === 'error' ? 'Problem' : 'Warning'}
            </span>
            {d.nodeId ? (
              <button
                type="button"
                className="shrink-0 font-mono text-sky-400 hover:underline"
                onClick={() => focus(d.nodeId!)}
              >
                {callOf(nodes, d.nodeId)}
              </button>
            ) : null}
            <span className="text-slate-300">{d.message}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Problems a more complete FFmpeg build would solve. */
const BUILD_PROBLEMS = new Set([
  'preflight.enhancedRtmp',
  'preflight.encoderMissing',
  'preflight.filterMissing',
  'preflight.protocolMissing'
])

const megabytes = (bytes: number): string => `${Math.round(bytes / 1e6)} MB`

/** Without FFmpeg nothing can start, so say so before anything is built, and offer to fix it. */
export function FfmpegBar() {
  const ffmpeg = useStore((s) => s.ffmpeg)
  const connected = useStore((s) => s.connected)
  const idle = useStore((s) => (s.snapshot?.status ?? 'idle') === 'idle')
  const lacking = useStore((s) => s.plan?.diagnostics.some((d) => BUILD_PROBLEMS.has(d.code)) ?? false)
  const install = useStore((s) => s.installFfmpeg)
  if (!connected || !ffmpeg) return null
  const { state, version, minimum, offer, install: running, error } = ffmpeg
  if (state === 'ready' && !running && !(lacking && offer)) return null

  const problem = {
    missing: 'Coil needs FFmpeg to handle video, and it was not found on this computer.',
    old: `Coil needs FFmpeg ${minimum} or newer. This computer has ${version ?? 'an older version'}.`,
    broken: 'The FFmpeg on this computer is incomplete or does not run.',
    ready: 'The FFmpeg on this computer lacks something this pipeline needs.'
  }[state]
  const percent = running && offer ? Math.floor((running.received / offer.bytes) * 100) : 0

  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-amber-900 bg-amber-950/60 px-4 py-2 text-sm text-amber-100"
    >
      {running ? (
        <>
          <span className="font-semibold">
            {running.phase === 'downloading' ? `Downloading FFmpeg: ${percent}%` : 'Unpacking FFmpeg…'}
          </span>
          <progress
            aria-label="FFmpeg download"
            className="h-2 w-48"
            max={100}
            value={running.phase === 'downloading' ? percent : 100}
          />
        </>
      ) : (
        <>
          <span className="font-semibold">{problem}</span>
          {offer ? (
            <>
              <button
                type="button"
                disabled={!idle}
                className="rounded bg-amber-200 px-3 py-1 font-semibold text-amber-950 hover:bg-amber-100 disabled:opacity-50"
                onClick={() => void install()}
              >
                {error ? 'Try again' : 'Install FFmpeg'}
              </button>
              <span className="text-amber-200/80">
                {idle
                  ? `Downloads FFmpeg ${offer.version} (${megabytes(offer.bytes)}) from the gyan.dev builds on GitHub, for Coil only.`
                  : 'Stop the pipeline first.'}
              </span>
            </>
          ) : (
            <span className="text-amber-200/80">
              Install FFmpeg {minimum} or newer with FFprobe, then restart Coil.
            </span>
          )}
          {error && <span className="basis-full text-red-300">{error}</span>}
        </>
      )}
    </div>
  )
}

const TOAST_LOOK = {
  info: 'border-sky-700 bg-sky-950 text-sky-100',
  warning: 'border-amber-700 bg-amber-950 text-amber-100',
  error: 'border-red-700 bg-red-950 text-red-100'
} as const

export function Toasts() {
  const toasts = useStore((s) => s.toasts)
  const dismiss = useStore((s) => s.dismissToast)
  return (
    <div
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-96 flex-col gap-2"
      role="status"
      aria-live="polite"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`pointer-events-auto flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm shadow-lg ${TOAST_LOOK[t.severity]}`}
        >
          <span className="flex-1 break-words">{t.message}</span>
          <button
            type="button"
            aria-label="Dismiss"
            className="opacity-70 hover:opacity-100"
            onClick={() => dismiss(t.id)}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  )
}
