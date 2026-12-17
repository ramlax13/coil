import { useRef, useState } from 'react'
import { ActivityButton } from './Operations'
import { headline, isActive } from '../model/operations'
import { hasErrors } from '@coil/schema'
import { getBlock } from '@coil/blocks'
import { emptyDoc, fromDoc, toDoc } from '../model/doc'
import { hasChanges, heldOutputs } from '../model/health'
import { appliedCanvas, reviewedPlan } from '../model/routing'
import { useStore } from '../store'

const BUTTON =
  'rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50'
const PRIMARY =
  'rounded-md bg-emerald-600 px-4 py-1.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50'
const DANGER =
  'rounded-md bg-red-600/90 px-4 py-1.5 text-sm font-semibold text-white hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-50'

const STATUS = {
  idle: { label: 'Stopped', dot: 'bg-slate-500' },
  applying: { label: 'Starting…', dot: 'bg-sky-400 animate-pulse' },
  running: { label: 'Running', dot: 'bg-emerald-400' },
  stopping: { label: 'Stopping…', dot: 'bg-slate-400 animate-pulse' }
} as const

export function Toolbar() {
  const name = useStore((s) => s.meta.name)
  const setMeta = useStore((s) => s.setMeta)
  const status = useStore((s) => s.snapshot?.status ?? 'idle')
  const connected = useStore((s) => s.connected)
  const applied = useStore(appliedCanvas)
  const reviewed = useStore(reviewedPlan)
  const planId = useStore((s) => s.snapshot?.planId)
  const plan = useStore((s) => s.plan)
  const busy = useStore((s) => s.busy)
  const apply = useStore((s) => s.apply)
  const stop = useStore((s) => s.stop)
  const setRunning = useStore((s) => s.setRunning)
  // How many outputs of the running pipeline are waiting to be started. A number, so that a new
  // snapshot every second does not redraw the toolbar.
  const held = useStore(
    (s) =>
      heldOutputs(
        s.snapshot,
        (id) => getBlock(s.nodes.find((n) => n.id === id)?.data.blockType ?? '')?.category === 'output'
      ).length
  )
  const replaceDoc = useStore((s) => s.replaceDoc)
  const toast = useStore((s) => s.toast)
  const hasBlocks = useStore((s) => s.nodes.length > 0)
  const fileInput = useRef<HTMLInputElement>(null)
  const [confirmingNew, setConfirmingNew] = useState(false)

  const blocked = !reviewed || !plan || hasErrors(plan.diagnostics)
  const pending = status === 'running' && hasChanges(plan?.diff)
  const runningLabel = useStore((s) => headline(s.snapshot))
  const activeCount = useStore((s) => s.snapshot?.outputs?.filter(isActive).length ?? 0)
  const confirmStop = useRef<HTMLDialogElement>(null)
  const [stoppingPlan, setStoppingPlan] = useState<string>()
  const look =
    status === 'running' && runningLabel !== 'Running'
      ? {
          label: runningLabel,
          dot: runningLabel === 'Preview' || runningLabel === 'Outputs off' ? 'bg-sky-400' : 'bg-amber-400'
        }
      : STATUS[status]

  const exportDoc = () => {
    const state = useStore.getState()
    const doc = toDoc({ meta: state.meta, nodes: state.nodes, edges: state.edges })
    const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `${state.meta.name.replace(/[^\w-]+/g, '-').toLowerCase() || 'pipeline'}.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  const importDoc = async (file: File | undefined) => {
    if (!file) return
    try {
      const loaded = fromDoc(JSON.parse(await file.text()))
      if (loaded.ok) replaceDoc(loaded.doc)
      else toast('error', `Could not open ${file.name}: ${loaded.error}`)
    } catch {
      toast('error', `Could not open ${file.name}: it is not a JSON file`)
    }
  }

  const newDoc = () => {
    // Clearing a canvas with work on it takes a second, explicit click.
    if (hasBlocks && !confirmingNew) {
      setConfirmingNew(true)
      return
    }
    setConfirmingNew(false)
    replaceDoc(emptyDoc())
  }

  return (
    <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-800 bg-slate-950 px-4 py-2">
      <img src="/logo.svg" alt="Coil" className="h-6 w-auto shrink-0" draggable={false} />
      <input
        aria-label="Pipeline name"
        value={name}
        onChange={(e) => setMeta({ name: e.target.value })}
        className="w-36 min-w-20 flex-1 max-w-64 rounded-md border border-transparent bg-transparent px-2 py-1 text-sm text-slate-200 hover:border-slate-700 focus:border-sky-500 focus:outline-none"
      />
      <div className="flex items-center gap-1.5">
        {confirmingNew ? (
          <>
            <span className="text-sm text-amber-300">Clear this pipeline?</span>
            <button type="button" className={BUTTON} onClick={newDoc}>
              Clear it
            </button>
            <button type="button" className={BUTTON} onClick={() => setConfirmingNew(false)}>
              Keep it
            </button>
          </>
        ) : (
          <button type="button" className={BUTTON} onClick={newDoc}>
            New
          </button>
        )}
        <button type="button" className={BUTTON} onClick={() => fileInput.current?.click()}>
          Open
        </button>
        <button type="button" className={BUTTON} onClick={exportDoc} disabled={!hasBlocks}>
          Export
        </button>
        <ActivityButton />
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => {
            void importDoc(e.target.files?.[0])
            e.target.value = ''
          }}
        />
      </div>

      <div className="ml-auto flex items-center gap-3">
        {!connected ? (
          <span className="flex items-center gap-2 text-sm text-amber-300">
            <span className="h-2 w-2 animate-pulse rounded-full bg-amber-400" />
            Reconnecting…
          </span>
        ) : (
          <span className="flex items-center gap-2 text-sm text-slate-300">
            <span className={`h-2 w-2 rounded-full ${look.dot}`} />
            {look.label}
          </span>
        )}
        {status === 'idle' ? (
          <>
            <button
              type="button"
              className={BUTTON}
              disabled={!reviewed || !plan?.canPreview || busy !== null}
              title={
                plan?.canPreview
                  ? 'Run the inputs and encoders so every block can be looked at. No output sends anything until you start it'
                  : 'Fix the problems listed below first'
              }
              onClick={() => void apply('hold')}
            >
              Preview
            </button>
            <button
              type="button"
              className={PRIMARY}
              disabled={!connected || blocked || busy !== null}
              title={blocked ? 'Fix the problems listed below first' : 'Start the pipeline, outputs included'}
              onClick={() => void apply()}
            >
              Start
            </button>
          </>
        ) : (
          <>
            {status === 'running' && held > 0 && (
              <button
                type="button"
                className={PRIMARY}
                disabled={!applied || busy !== null}
                title={applied ? 'Start every held output' : 'Apply or undo changes before starting outputs'}
                onClick={() => void setRunning({ allOutputs: true })}
              >
                {held === 1 ? 'Start the output' : `Start all ${held} outputs`}
              </button>
            )}
            {pending && (
              <button
                type="button"
                className={PRIMARY}
                disabled={!connected || blocked || busy !== null}
                onClick={() => void apply()}
              >
                Apply changes
              </button>
            )}
            <button
              type="button"
              className={DANGER}
              disabled={!connected || !planId || busy !== null || status !== 'running'}
              onClick={() => {
                if (!planId) return
                if (activeCount === 0) return void stop(planId)
                setStoppingPlan(planId)
                confirmStop.current?.showModal()
              }}
            >
              Stop
            </button>
          </>
        )}
      </div>
      <dialog
        ref={confirmStop}
        aria-labelledby="stop-title"
        className="m-auto w-[420px] rounded-xl border border-slate-700 bg-slate-950 p-6 text-slate-100 shadow-2xl backdrop:bg-slate-950/70"
      >
        <h2 id="stop-title" className="text-lg font-semibold">
          Stop the pipeline?
        </h2>
        <p className="my-4 text-sm leading-6 text-slate-300">
          All streams and recordings will end. This affects the running pipeline, including outputs removed
          from the canvas since the last Apply.
        </p>
        {stoppingPlan && stoppingPlan !== planId && (
          <p role="alert" className="mb-3 text-sm text-amber-300">
            The pipeline changed. Close this dialog and check the active outputs again.
          </p>
        )}
        <div className="flex justify-end gap-3">
          <button className={BUTTON} type="button" onClick={() => confirmStop.current?.close()}>
            Keep running
          </button>
          <button
            className={DANGER}
            type="button"
            disabled={
              !connected || busy !== null || status !== 'running' || !stoppingPlan || stoppingPlan !== planId
            }
            onClick={() => {
              confirmStop.current?.close()
              if (stoppingPlan) void stop(stoppingPlan)
            }}
          >
            Stop all
          </button>
        </div>
      </dialog>
    </header>
  )
}
