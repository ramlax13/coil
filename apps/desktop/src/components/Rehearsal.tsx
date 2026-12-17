import { useState } from 'react'
import { appliedCanvas } from '../model/routing'
import { isRehearsal, rehearsalDoc } from '../model/rehearsal'
import { useStore } from '../store'

/** A small static wiring diagram for the sample, distinct from the live program monitor. */
function Diagram() {
  return (
    <svg aria-hidden="true" className="h-auto w-full" viewBox="0 0 344 108" fill="none">
      <g strokeWidth="2" strokeLinejoin="round">
        <path d="M88 23 H124 Q132 23 132 31 V46 H160" stroke="#34d399" />
        <path d="M88 85 H124 Q132 85 132 77 V62 H160" stroke="#64748b" strokeDasharray="5 4" />
        <path d="M195 54 H252" stroke="#34d399" />
      </g>
      <defs>
        <g id="rehearsal-bars">
          {['#cbd5e1', '#facc15', '#22d3ee', '#4ade80', '#e879f9', '#f87171', '#60a5fa'].map((fill, i) => (
            <rect key={fill} x={i * 10} y="0" width="10" height="30" fill={fill} />
          ))}
          <path d="M10 30H30V37H10Z" fill="#cbd5e1" />
          <path d="M30 30H50V37H30Z" fill="#334155" />
        </g>
      </defs>
      <rect x="8" y="0.5" width="81" height="46" rx="5" fill="#020617" stroke="#475569" />
      <use href="#rehearsal-bars" x="14" y="5" />
      <rect x="8" y="61.5" width="81" height="46" rx="5" fill="#0f172a" stroke="#475569" />
      <path d="M15 84.5H82 M48 66V103 M26 66V103 M70 66V103" stroke="#334155" />
      <circle cx="48" cy="84.5" r="15" stroke="#38bdf8" strokeWidth="2" />
      <path d="M40 84.5H56 M48 77V92" stroke="#38bdf8" strokeWidth="2" />
      <rect x="155" y="35" width="40" height="38" rx="7" fill="#0f172a" stroke="#64748b" />
      <circle cx="164" cy="46" r="3" fill="#34d399" />
      <circle cx="164" cy="62" r="3" fill="#64748b" />
      <circle cx="186" cy="54" r="3" fill="#34d399" />
      <path d="M164 46 186 54" stroke="#34d399" strokeWidth="2.5" />
      <rect x="249" y="28" width="87" height="52" rx="6" fill="#020617" stroke="#34d399" strokeWidth="2" />
      <use href="#rehearsal-bars" x="257" y="35.5" />
    </svg>
  )
}

export function EmptyCanvas() {
  const idle = useStore((s) => s.connected && s.snapshot?.status === 'idle' && !s.busy)
  const load = () => {
    const state = useStore.getState()
    if (!state.connected || state.snapshot?.status !== 'idle' || state.busy || state.nodes.length) return
    const doc = rehearsalDoc()
    state.replaceDoc(doc)
    state.onNodesChange([{ type: 'select', id: 'program', selected: true }])
  }
  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-5">
      <div className="w-full max-w-sm text-center">
        <h2 className="text-xl font-semibold text-slate-100">Build a signal path</h2>
        <p className="mt-2 text-sm leading-5 text-slate-400">
          Add an input from the left, then connect it to an encoder and one or more outputs.
        </p>
        {idle && (
          <div className="mt-7 rounded-xl border border-slate-700 bg-slate-900/95 p-5 shadow-lg">
            <Diagram />
            <h3 className="mt-5 text-base font-semibold text-white">Try automatic failover</h3>
            <p className="my-2 text-sm leading-5 text-slate-400">
              Cut the main encoder and watch the backup take over. Both signals are generated locally.
            </p>
            <button
              type="button"
              onClick={load}
              className="nodrag nopan pointer-events-auto mt-2 rounded-md bg-sky-400 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-sky-300 focus-visible:outline-sky-300"
            >
              Load failover demo
            </button>
            <p className="mt-3 text-xs text-slate-400">No camera, keys or external destinations</p>
          </div>
        )}
      </div>
    </div>
  )
}

/** The controls use the same real, supervised start/stop path as any other encoder. */
export function RehearsalBar() {
  const demo = useStore(isRehearsal)
  const applied = useStore(appliedCanvas)
  const snapshot = useStore((s) => s.snapshot)
  const connected = useStore((s) => s.connected)
  const busy = useStore((s) => !!s.busy)
  const selected = useStore((s) => s.selectedId === 'program')
  const [cut, setCut] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  if (!demo || dismissed || !connected || !snapshot) return null
  if (snapshot.status !== 'idle' && (!applied || snapshot.outputs?.length)) return null
  const selection = snapshot.nodes.program?.selection
  const off = snapshot.nodes.main?.off === 'self'
  const ready = !!(selection?.backupReady && selection.mainReady && selection.active === 'main')
  const backup = selection?.active === 'backup'
  const toggle = () => {
    const s = useStore.getState()
    if (
      !isRehearsal(s) ||
      !appliedCanvas(s) ||
      s.busy ||
      s.snapshot?.outputs?.length ||
      s.snapshot?.planId !== snapshot.planId
    )
      return
    if (!off && !ready) return
    if (!off) setCut(true)
    void s.setRunning(off ? { on: ['main'] } : { off: ['main'] })
  }
  const cue = !applied
    ? 'Press Start to run the bars and standby card locally.'
    : off
      ? backup
        ? 'On backup. Restore main to begin the return check.'
        : 'Main encoder stopped. Watch the switch and the Program monitor.'
      : backup
        ? 'Checking main. The switch waits four steady seconds before returning.'
        : !ready
          ? 'Waiting for main and checking the standby for motion and sound.'
          : cut
            ? 'Back on main. Check the bars and audio meters in Program.'
            : 'Both sources ready. Cut main to see the moving standby card.'
  return (
    <section
      aria-label="Failover rehearsal"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-sky-900/70 bg-sky-950/55 px-4 py-2.5 text-sm"
    >
      <strong className="text-sky-300">Local rehearsal</strong>
      <span role="status" className="flex-1 basis-80 text-slate-200">
        {cue}
        {!selected && ' Select Program for its picture and meters.'}
      </span>
      {applied && (
        <button
          type="button"
          disabled={busy || (!off && !ready)}
          onClick={toggle}
          className={`rounded-md border px-3 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50 ${off ? 'border-emerald-600 bg-emerald-950 text-emerald-200 hover:bg-emerald-900' : 'border-amber-600 bg-amber-950 text-amber-200 hover:bg-amber-900'}`}
        >
          {off ? 'Restore main' : 'Cut main'}
        </button>
      )}
      <button
        type="button"
        aria-label="Hide rehearsal guide"
        title="Hide rehearsal guide"
        className="px-2 text-slate-400 hover:text-white"
        onClick={() => setDismissed(true)}
      >
        ✕
      </button>
    </section>
  )
}
