import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  useNodesInitialized,
  useReactFlow
} from '@xyflow/react'
import type { Edge } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { DragEvent } from 'react'
import { canConnect } from '../model/doc'
import { appliedCanvas, routeClass } from '../model/routing'
import { useStore } from '../store'
import { BlockNode } from './BlockNode'

const nodeTypes = { block: BlockNode }
export const DRAG_TYPE = 'application/x-coil-block'

export function Canvas() {
  const nodes = useStore((s) => s.nodes)
  const edges = useStore((s) => s.edges)
  const health = useStore((s) => (appliedCanvas(s) ? s.snapshot?.nodes : undefined))
  const onNodesChange = useStore((s) => s.onNodesChange)
  const onEdgesChange = useStore((s) => s.onEdgesChange)
  const onConnect = useStore((s) => s.onConnect)
  const addBlock = useStore((s) => s.addBlock)
  const docId = useStore((s) => s.meta.id)
  const loaded = useStore((s) => s.loaded)
  const { fitView, screenToFlowPosition } = useReactFlow()

  // Show the whole pipeline when one is loaded or opened. The canvas mounts before the saved pipeline
  // arrives, so its own initial fit sees nothing; fit once per document, after its blocks are measured.
  const measured = useNodesInitialized()
  const fittedDoc = useRef<string | null>(null)
  const hasNodes = nodes.length > 0
  useEffect(() => {
    if (!loaded || !measured || !hasNodes || fittedDoc.current === docId) return
    fittedDoc.current = docId
    // One frame later: "measured" is reported a moment before the sizes are usable for fitting.
    const frame = requestAnimationFrame(() => void fitView({ maxZoom: 1, padding: 0.15 }))
    return () => cancelAnimationFrame(frame)
  }, [loaded, measured, hasNodes, docId, fitView])

  // An edge is drawn "flowing" while media is actually moving across it.
  const shownEdges = useMemo<Edge[]>(
    () =>
      edges.map((e) => {
        const className = health && routeClass(e, health)
        return className ? { ...e, className } : e
      }),
    [edges, health]
  )

  const isValidConnection = useCallback(
    (c: { source: string | null; target: string | null; targetHandle?: string | null }) =>
      canConnect(nodes, edges, c.source, c.target, c.targetHandle),
    [nodes, edges]
  )

  const onDrop = useCallback(
    (event: DragEvent) => {
      const blockType = event.dataTransfer.getData(DRAG_TYPE)
      if (!blockType) return
      event.preventDefault()
      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY })
      addBlock(blockType, { x: position.x - 120, y: position.y - 40 })
    },
    [addBlock, screenToFlowPosition]
  )

  return (
    <ReactFlow
      colorMode="dark"
      nodes={nodes}
      edges={shownEdges}
      nodeTypes={nodeTypes}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      onConnect={onConnect}
      isValidConnection={isValidConnection}
      onDrop={onDrop}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(DRAG_TYPE)) e.preventDefault()
      }}
      deleteKeyCode={['Delete', 'Backspace']}
      defaultEdgeOptions={{ type: 'smoothstep' }}
      fitView
      fitViewOptions={{ maxZoom: 1, padding: 0.15 }}
      minZoom={0.3}
    >
      <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="#1e293b" />
      <Controls showInteractive={false} />
      {nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="max-w-sm text-center text-slate-500">
            <div className="text-lg font-medium text-slate-300">Start with an input</div>
            <p className="mt-2 text-sm">
              Add blocks from the left, then connect them left to right: an input, optionally an encoder, and
              one or more outputs.
            </p>
          </div>
        </div>
      )}
    </ReactFlow>
  )
}
