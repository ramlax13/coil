import { useEffect, useRef, useState } from 'react'
import { useNodesInitialized, useReactFlow } from '@xyflow/react'
import { blocks } from '@coil/blocks'
import type { BlockCategory } from '@coil/blocks'
import { slotFor } from '../model/doc'
import { CATEGORY_LOOK } from '../model/summary'
import { useStore } from '../store'
import { DRAG_TYPE } from './Canvas'

const ORDER: BlockCategory[] = ['input', 'switch', 'filter', 'process', 'output']

/** The list of available blocks. Click one to add it, or drag it onto the canvas. */
export function Palette() {
  const addBlock = useStore((s) => s.addBlock)
  const { fitView } = useReactFlow()
  const [query, setQuery] = useState('')

  // Bring a block added from here into view, once the canvas has measured it. Waiting on the canvas
  // rather than on a timer matters when several blocks are added in quick succession.
  const measured = useNodesInitialized()
  const fitPending = useRef(false)
  useEffect(() => {
    if (!measured || !fitPending.current) return
    fitPending.current = false
    // One frame later: "measured" is reported a moment before the sizes are usable for fitting.
    requestAnimationFrame(() => void fitView({ maxZoom: 1, padding: 0.15, duration: 200 }))
  }, [measured, fitView])

  const addInColumn = (blockType: string, category: BlockCategory) => {
    fitPending.current = true
    addBlock(blockType, slotFor(useStore.getState().nodes, category))
  }

  // Match on what a block does as well as its name: "frame rate" should find the Encoder.
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = blocks.filter((b) => {
    const haystack = `${b.ui.label} ${b.ui.description}`.toLowerCase()
    return words.every((w) => haystack.includes(w))
  })

  return (
    <aside className="flex w-56 shrink-0 flex-col border-r border-slate-800 bg-slate-950">
      <div className="border-b border-slate-800 p-3">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Find a block…"
          aria-label="Find a block"
          className="w-full rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
        />
      </div>
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-3">
        {shown.length === 0 && <p className="text-xs text-slate-500">No block matches “{query}”.</p>}
        {ORDER.map((category) => {
          const inCategory = shown.filter((b) => b.category === category)
          if (inCategory.length === 0) return null
          return (
            <section key={category}>
              <h2
                className={`mb-1.5 text-[11px] font-semibold tracking-wider uppercase ${CATEGORY_LOOK[category].text}`}
              >
                {CATEGORY_LOOK[category].title}
              </h2>
              <div className="flex flex-col gap-1.5">
                {inCategory.map((b) => (
                  <button
                    key={b.type}
                    type="button"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(DRAG_TYPE, b.type)
                      e.dataTransfer.effectAllowed = 'copy'
                    }}
                    onClick={() => addInColumn(b.type, category)}
                    title={b.ui.description}
                    className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-2 text-left text-sm text-slate-200 hover:border-slate-600 hover:bg-slate-800"
                  >
                    <span className="text-base">{b.ui.icon}</span>
                    <span className="truncate">{b.ui.label}</span>
                  </button>
                ))}
              </div>
            </section>
          )
        })}
      </div>
    </aside>
  )
}
