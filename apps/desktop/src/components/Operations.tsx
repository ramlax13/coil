import { useRef } from 'react'
import type { EngineSnapshot, OutputHealth } from '@coil/schema'
import { diagnosticsReport, outputLabel, outputTone } from '../model/operations'
import { useStore } from '../store'

const ink = {
  good: 'text-emerald-300',
  warning: 'text-amber-300',
  danger: 'text-rose-300',
  neutral: 'text-slate-400'
}
const severity = { info: 'text-sky-300', warning: 'text-amber-300', error: 'text-rose-300' }
const control =
  'rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-slate-200 hover:bg-slate-700 focus-visible:outline-sky-400'

function OutputState({ row }: { row: OutputHealth }) {
  return (
    <span className={`flex items-center gap-1.5 whitespace-nowrap font-medium ${ink[outputTone(row)]}`}>
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />
      {outputLabel(row)}
    </span>
  )
}

/** The strip belongs to the applied pipeline, even when the canvas has been replaced. */
export function OutputStrip() {
  const snapshot = useStore((s) => s.snapshot)
  const connected = useStore((s) => s.connected)
  if (!snapshot) return null
  if (!connected)
    return (
      <div
        role="alert"
        className="border-b border-amber-900 bg-amber-950/60 px-4 py-2 text-sm text-amber-200"
      >
        Engine connection lost. Output status is unknown. Check the receivers before restarting.
      </div>
    )
  if (snapshot.status !== 'running') return null
  const outputs = snapshot.outputs ?? []
  const switches = Object.values(snapshot.nodes).filter((n) => n.selection)
  const errors = snapshot.diagnostics.filter(
    (d) => d.code === 'engine.registryUnavailable' || d.code === 'engine.logsUnavailable'
  )
  if (!outputs.length && !switches.length && !errors.length) return null
  return (
    <>
      {errors.map((d) => (
        <div role="alert" className="bg-amber-950 px-4 py-1.5 text-sm text-amber-200" key={d.code}>
          {d.message}
        </div>
      ))}
      <div
        aria-label="Applied outputs"
        className="flex min-h-10 shrink-0 items-center overflow-x-auto border-b border-slate-800 bg-slate-900/80 px-4 text-xs"
      >
        <span className="mr-4 shrink-0 text-[10px] font-semibold uppercase tracking-[.15em] text-slate-400">
          Program
        </span>
        {switches.map((n) => (
          <span
            key={n.nodeId}
            className={`shrink-0 border-l border-slate-700 px-4 ${n.selection?.backupReady && n.selection.mainReady ? 'text-slate-200' : 'text-amber-300'}`}
          >
            <strong>{n.selection?.label ?? n.nodeId}</strong> · {n.detail}
          </span>
        ))}
        {outputs.map((o) => (
          <div className="flex shrink-0 items-center gap-3 border-l border-slate-700 px-4" key={o.nodeId}>
            <span title={o.label} className="max-w-40 truncate text-slate-200">
              {o.label}
            </span>
            <OutputState row={o} />
          </div>
        ))}
      </div>
    </>
  )
}

function download(snapshot: EngineSnapshot, connected: boolean) {
  const report = diagnosticsReport(snapshot, connected)
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' })
  )
  link.download = 'coil-diagnostics-' + report.generatedAt.replace(/[:.]/g, '-') + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

const time = (at: number) => new Date(at).toISOString().slice(11, 19)
export function ActivityButton() {
  const ref = useRef<HTMLDialogElement>(null)
  const snapshot = useStore((s) => s.snapshot)
  const connected = useStore((s) => s.connected)
  const events = snapshot?.incidents ?? []
  const outputs = snapshot?.outputs ?? []
  return (
    <>
      <button
        type="button"
        className={control}
        onClick={() => ref.current?.showModal()}
        title="Applied outputs, recent events and diagnostics"
      >
        Activity
      </button>
      <dialog
        ref={ref}
        className="m-auto max-h-[85vh] w-[min(860px,90vw)] overflow-auto rounded-xl border border-slate-700 bg-slate-950 p-0 text-slate-100 shadow-2xl backdrop:bg-slate-950/70"
        aria-labelledby="activity-title"
      >
        <div className="sticky top-0 flex items-center justify-between border-b border-slate-800 bg-slate-950 px-6 py-4">
          <h2 id="activity-title" className="text-lg font-semibold">
            Engine activity
          </h2>
          <button className={control} type="button" onClick={() => ref.current?.close()}>
            Close
          </button>
        </div>
        <div className="p-6 pt-4 text-sm">
          {!connected && (
            <p role="alert" className="mb-3 text-amber-300">
              Disconnected. The last reading may be out of date.
            </p>
          )}
          {outputs.length > 0 && (
            <>
              <h3 className="font-semibold">Applied outputs</h3>
              <p className="mb-3 mt-1 text-xs text-slate-400">
                These readings come from Coil. Verify the picture and sound at the receiver.
              </p>
              <table className="w-full table-auto text-right text-xs tabular-nums">
                <thead className="text-slate-400">
                  <tr>
                    <th className="text-left">Output</th>
                    <th className="text-left">State</th>
                    <th>Speed</th>
                    <th>Drift</th>
                    <th>Drops</th>
                    <th>Restarts</th>
                  </tr>
                </thead>
                <tbody>
                  {outputs.map((o, i) => {
                    const n = snapshot?.nodes[o.nodeId]
                    const s = n?.stats
                    return (
                      <tr className="border-b border-slate-800" key={o.nodeId}>
                        <td className="max-w-56 truncate py-2 text-left">
                          <span className="mr-2 text-slate-500">{i + 1}</span>
                          {o.label}
                        </td>
                        <td>
                          <OutputState row={o} />
                        </td>
                        <td>{s?.speed === undefined ? '—' : `${s.speed.toFixed(2)}×`}</td>
                        <td>{s?.driftMs === undefined ? '—' : `${s.driftMs} ms`}</td>
                        <td>{s?.dropFrames ?? '—'}</td>
                        <td>{n?.restarts ?? '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </>
          )}
          <section className="mt-5 flex items-center justify-between gap-6 border-y border-slate-800 py-4">
            <p className="max-w-lg text-xs leading-5 text-slate-400">
              Save timings, output states and event types to JSON. The report excludes names, addresses, keys,
              paths and log text.
            </p>
            <button
              type="button"
              className={control + ' shrink-0'}
              disabled={!snapshot}
              onClick={() => snapshot && download(snapshot, connected)}
            >
              Save diagnostics
            </button>
          </section>
          <div className="mb-2 mt-5 flex items-baseline justify-between">
            <h3 className="font-semibold">Recent events</h3>
            <span className="text-xs text-slate-400">Last 64 events · UTC</span>
          </div>
          {events.length === 0 && <p className="py-4 text-slate-400">No events since the engine opened.</p>}
          <ol>
            {[...events].reverse().map((e, i) => (
              <li
                key={`${e.at}-${i}`}
                className="grid grid-cols-[5rem_6rem_1fr] items-baseline gap-3 border-t border-slate-800/70 py-2.5 text-xs"
              >
                <time className="font-mono text-slate-400" title={new Date(e.at).toISOString()}>
                  {time(e.at)}
                </time>
                <span className={`font-medium capitalize ${severity[e.severity]}`}>{e.kind}</span>
                <span className="break-words leading-5 text-slate-200">{e.message}</span>
              </li>
            ))}
          </ol>
        </div>
      </dialog>
    </>
  )
}
