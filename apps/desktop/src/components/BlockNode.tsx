import { Handle, Position } from '@xyflow/react'
import type { NodeProps } from '@xyflow/react'
import { memo } from 'react'
import { getBlock } from '@coil/blocks'
import { canSwitch, cleanLabel } from '../model/doc'
import type { FlowNode } from '../model/doc'
import { nodeLook, statsLine } from '../model/health'
import { appliedCanvas } from '../model/routing'
import { CATEGORY_LOOK, summarize } from '../model/summary'
import { useStore } from '../store'

/** One block on the canvas: what it is, how it is set up, and how it is doing right now. */
function BlockNodeView({ id, data, selected }: NodeProps<FlowNode>) {
  const block = getBlock(data.blockType)
  const health = useStore((s) => s.snapshot?.nodes[id])
  const running = useStore(appliedCanvas)
  const busy = useStore((s) => s.busy !== null)
  const setRunning = useStore((s) => s.setRunning)
  const errorCount = useStore(
    (s) => (s.plan?.diagnostics ?? []).filter((d) => d.nodeId === id && d.severity === 'error').length
  )
  const warningCount = useStore(
    (s) => (s.plan?.diagnostics ?? []).filter((d) => d.nodeId === id && d.severity === 'warning').length
  )

  if (!block) {
    return (
      <div className="rounded-lg border border-red-500 bg-slate-900 px-3 py-2 text-xs text-red-300">
        Unknown block: {data.blockType}
      </div>
    )
  }
  const look = CATEGORY_LOOK[block.category]
  const state = nodeLook(running ? health : undefined)
  const stats = statsLine(health?.stats)
  const label = cleanLabel(data.label)
  const name = label ?? block.ui.label
  const off = running ? health?.off : undefined
  // Encoders and outputs can be stopped and started by themselves. A block that is off because
  // what feeds it is stopped has nothing to start: its own button would do nothing.
  const switchable = running && health !== undefined && canSwitch(data.blockType) && off !== 'upstream'

  return (
    <div
      className={`w-60 rounded-xl border-2 bg-slate-900/95 shadow-lg shadow-black/40 transition-colors ${
        selected ? look.ring : look.border
      } ${off ? 'opacity-60' : ''}`}
    >
      <div className={`h-1.5 rounded-t-[10px] ${look.bar}`} />
      {block.category === 'switch' ? (
        // Two inputs, named: which is which is the whole point of the block.
        <>
          <Handle
            id="main"
            type="target"
            position={Position.Left}
            style={{ top: '36%', background: look.handle }}
          />
          <span
            className="pointer-events-none absolute right-full mr-2.5 -translate-y-full text-[10px] font-medium text-cyan-300"
            style={{ top: '36%' }}
          >
            main
          </span>
          <Handle
            id="backup"
            type="target"
            position={Position.Left}
            style={{ top: '74%', background: '#94a3b8' }}
          />
          <span
            className="pointer-events-none absolute right-full mr-2.5 -translate-y-full text-[10px] font-medium text-slate-400"
            style={{ top: '74%' }}
          >
            backup
          </span>
        </>
      ) : (
        block.category !== 'input' && (
          <Handle type="target" position={Position.Left} style={{ background: look.handle }} />
        )
      )}

      <div className="p-3">
        <div className="flex items-start gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-700/60 bg-slate-800 text-lg">
            {block.ui.icon}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-white" title={name}>
              {name}
            </div>
            {label ? (
              <div className={`truncate text-[11px] ${look.text}`}>{block.ui.label}</div>
            ) : (
              <div className={`truncate font-mono text-[11px] ${look.text}`}>{id}</div>
            )}
          </div>
          {switchable && (
            <button
              type="button"
              // `nodrag`: a press on the button is a press, not the start of moving the block.
              className={`nodrag nopan flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[11px] disabled:opacity-50 ${
                off
                  ? 'border-emerald-600 bg-emerald-600/20 text-emerald-300 hover:bg-emerald-600/40'
                  : 'border-slate-600 bg-slate-800 text-slate-300 hover:border-red-500 hover:text-red-300'
              }`}
              aria-label={off ? `Start ${name}` : `Stop ${name}`}
              title={
                off
                  ? `Start ${name}`
                  : block.category === 'process'
                    ? `Stop ${name}. This can interrupt downstream outputs.`
                    : `Stop ${name}`
              }
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation()
                void setRunning(off ? { on: [id] } : { off: [id] })
              }}
            >
              {off ? '▶' : '■'}
            </button>
          )}
          {errorCount > 0 ? (
            <span
              title={`${errorCount} problem(s) to fix`}
              className="rounded bg-red-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-red-300"
            >
              {errorCount} ✕
            </span>
          ) : warningCount > 0 ? (
            <span
              title={`${warningCount} warning(s)`}
              className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-amber-300"
            >
              {warningCount} !
            </span>
          ) : null}
        </div>

        <div
          className="mt-2.5 truncate border-t border-slate-700/50 pt-2 text-xs text-slate-400"
          title={summarize(data.blockType, data.config)}
        >
          {summarize(data.blockType, data.config)}
        </div>

        {running && health && (
          <div className="mt-2 flex items-center gap-1.5 text-xs">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${state.dot} ${state.pulse ? 'animate-pulse' : ''}`}
            />
            <span className={`font-medium ${state.text}`}>{state.label}</span>
            {stats && <span className="truncate text-slate-400">· {stats}</span>}
            {!stats && health.detail && (
              <span className="truncate text-slate-500" title={health.detail}>
                · {health.detail}
              </span>
            )}
          </div>
        )}
      </div>

      {block.category !== 'output' && (
        <Handle type="source" position={Position.Right} style={{ background: look.handle }} />
      )}
    </div>
  )
}

export const BlockNode = memo(BlockNodeView)
