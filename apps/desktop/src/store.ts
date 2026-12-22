import { addEdge, applyEdgeChanges, applyNodeChanges } from '@xyflow/react'
import type { Connection, Edge, EdgeChange, NodeChange } from '@xyflow/react'
import { create } from 'zustand'
import type {
  CaptureDevices,
  EngineSnapshot,
  FfmpegStatus,
  HostEvent,
  LogLine,
  PlanReply,
  PreviewSink,
  ProbeReply
} from '@coil/schema'
import { createHttpClient, takeToken, watchToken } from './host/client'
import type { HostClient } from './host/client'
import { getBlock } from '@coil/blocks'
import { canConnect, emptyDoc, fromDoc, labelsOf, newNode, switchHandleFor, toDoc } from './model/doc'
import type { DocMeta, EditorDoc, FlowNode } from './model/doc'
import { appendHistory } from './model/health'
import { appliedCanvas, reviewedPlan } from './model/routing'
import type { History } from './model/health'

export interface Toast {
  id: number
  severity: 'info' | 'warning' | 'error'
  message: string
}

const MAX_LOG_LINES = 300
const SAVE_DELAY_MS = 400
const TOAST_MS = 8000

interface State {
  /** False until the first state has loaded, and whenever the link to the host is down. */
  connected: boolean
  loaded: boolean
  meta: DocMeta
  nodes: FlowNode[]
  edges: Edge[]
  selectedId: string | null
  /** Engine state, mirrored. The editor never decides for itself what is running. */
  snapshot: EngineSnapshot | null
  /** Latest dry run of the canvas: diagnostics, and what applying it would change. */
  plan: PlanReply | null
  /** Whether the engine has a usable FFmpeg, and how an install is going. */
  ffmpeg: FfmpegStatus | null
  secretIds: string[]
  secretsPersist: boolean
  busy: 'applying' | 'stopping' | 'switching' | null
  logs: Record<string, LogLine[]>
  /** Recent bitrate of each block, for the graph in the inspector. Kept here, so it is lost on reload. */
  history: History
  /** Whether the inspector shows a live preview of the selected block. Costs a small decode while on. */
  monitorOn: boolean
  toasts: Toast[]

  start: () => () => void
  addBlock: (blockType: string, position: { x: number; y: number }) => void
  updateConfig: (nodeId: string, config: Record<string, unknown>) => void
  /** Give a block a name of its own, or take it away with an empty one. Restarts nothing. */
  setLabel: (nodeId: string, label: string) => void
  removeNode: (nodeId: string) => void
  select: (nodeId: string | null) => void
  onNodesChange: (changes: NodeChange<FlowNode>[]) => void
  onEdgesChange: (changes: EdgeChange[]) => void
  onConnect: (connection: Connection) => void
  setMeta: (patch: Partial<DocMeta>) => void
  replaceDoc: (doc: EditorDoc) => void
  /** Start the pipeline, or apply the canvas to a running one. `hold` starts with every output held. */
  apply: (outputs?: 'hold') => Promise<void>
  /** Start or stop single encoders and outputs of the running pipeline; `allOutputs` ends a hold. */
  setRunning: (change: { on?: string[]; off?: string[]; allOutputs?: boolean }) => Promise<void>
  stop: (expectedPlanId: string) => Promise<void>
  restartWorker: (workerId: string) => Promise<void>
  loadLogs: (workerId: string) => Promise<void>
  setSecret: (id: string, value: string) => Promise<void>
  deleteSecret: (id: string) => Promise<void>
  ingestAddress: (nodeId: string) => Promise<{ server: string; streamKey: string } | null>
  /** The address a receiver uses to call in to a listener output. It includes the key. */
  listenerAddress: (nodeId: string) => Promise<{ url: string } | null>
  preview: (nodeId: string, sink: PreviewSink) => () => void
  /** The cameras, capture cards and audio inputs on the computer the engine runs on. */
  listDevices: () => Promise<CaptureDevices>
  /** Ask an input's source what tracks it holds, using the settings as they are in the form. */
  probeSource: (nodeId: string, blockType: string, config: Record<string, unknown>) => Promise<ProbeReply>
  installFfmpeg: () => Promise<void>
  setMonitorOn: (on: boolean) => void
  toast: (severity: Toast['severity'], message: string) => void
  dismissToast: (id: number) => void
}

let client: HostClient
let saveTimer: ReturnType<typeof setTimeout> | undefined
let toastId = 0

export const useStore = create<State>((set, get) => {
  const currentDoc = () => toDoc({ meta: get().meta, nodes: get().nodes, edges: get().edges })

  const fail = (what: string) => (err: unknown) =>
    get().toast('error', `${what}: ${err instanceof Error ? err.message : String(err)}`)

  // A slower preflight (hardware, ports or capture devices) must not overwrite the newest edit.
  let planGeneration = 0
  const invalidate = () => {
    ++planGeneration
    set({ plan: null })
  }
  const replan = async () => {
    const generation = ++planGeneration
    set({ plan: null })
    try {
      const plan = await client.call('engine.plan', { doc: currentDoc() })
      if (generation === planGeneration) set({ plan })
    } catch (err) {
      if (generation === planGeneration) fail('Could not check the pipeline')(err)
    }
  }

  /** The canvas changed: autosave and re-check, once the user pauses. */
  const docChanged = (mediaChanged = true) => {
    if (mediaChanged) invalidate()
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      const doc = currentDoc()
      client.call('doc.save', { doc }).catch(fail('Could not save the pipeline'))
      // Never give the running pipeline labels from a different document with reused IDs.
      if (appliedCanvas(get()))
        client
          .call('engine.rename', { names: labelsOf(get().nodes), expectedPlanId: get().snapshot?.planId })
          .catch(() => {})
      // A layout edit can follow a media edit within one debounce period.
      if (mediaChanged || !get().plan) void replan()
    }, SAVE_DELAY_MS)
  }

  let connectionGeneration = 0
  const load = async () => {
    const generation = ++connectionGeneration
    const before = get().snapshot
    const state = await client.call('state.get', {})
    if (generation !== connectionGeneration) return
    const latest = get().snapshot
    const newer = latest !== null && latest !== before && latest.revision > state.snapshot.revision
    const patch: Partial<State> = {
      snapshot: newer ? latest : state.snapshot,
      secretIds: state.secretIds,
      secretsPersist: state.secretsPersist,
      connected: true
    }
    // Only take the saved document on first load: after a reconnect, what is on screen is newer.
    if (!get().loaded) {
      const saved = state.doc === null ? null : fromDoc(state.doc)
      const doc = saved?.ok ? saved.doc : emptyDoc()
      Object.assign(patch, { meta: doc.meta, nodes: doc.nodes, edges: doc.edges, loaded: true })
    }
    set(patch)
    client
      .call('ffmpeg.status', {})
      .then((ffmpeg) => generation === connectionGeneration && set({ ffmpeg }))
      .catch(fail('Could not check FFmpeg'))
    await replan()
  }

  const onEvent = (event: HostEvent) => {
    switch (event.type) {
      case 'snapshot':
        // Snapshots can arrive out of order across a reconnect; never go backwards.
        if (event.snapshot.revision >= (get().snapshot?.revision ?? 0)) {
          const previous = get().snapshot
          const changed = previous?.planId !== event.snapshot.planId
          const different = previous?.docId !== event.snapshot.docId
          set({
            snapshot: event.snapshot,
            history: appendHistory(different ? {} : get().history, event.snapshot, Date.now()),
            ...(different ? { logs: {} } : {})
          })
          // Another window can apply a pipeline between preflight and a click.
          if (changed && get().connected && get().loaded && !get().busy) void replan()
        }
        break
      case 'log': {
        const { log } = event
        const lines = [...(get().logs[log.workerId] ?? []), log].slice(-MAX_LOG_LINES)
        set({ logs: { ...get().logs, [log.workerId]: lines } })
        break
      }
      case 'alert':
        get().toast(event.severity, event.message)
        break
      case 'ffmpeg': {
        const finished = get().ffmpeg?.install && !event.status.install
        set({ ffmpeg: event.status })
        if (finished && !event.status.error) {
          get().toast('info', 'FFmpeg is installed.')
          void replan()
        }
        break
      }
      case 'secrets':
        set({ secretIds: event.secretIds })
        void replan()
        break
    }
  }

  const initial = emptyDoc()
  return {
    connected: false,
    loaded: false,
    meta: initial.meta,
    nodes: [],
    edges: [],
    selectedId: null,
    snapshot: null,
    plan: null,
    ffmpeg: null,
    secretIds: [],
    secretsPersist: false,
    busy: null,
    logs: {},
    history: {},
    monitorOn: true,
    toasts: [],

    start() {
      client = createHttpClient(takeToken())
      const stopWatching = watchToken()
      const unsubscribe = client.subscribe(onEvent, (connected) => {
        if (connected) {
          const request = load()
          const generation = connectionGeneration
          request.catch(() => {
            if (generation === connectionGeneration) set({ connected: false })
          })
        } else {
          connectionGeneration++
          invalidate()
          set({ connected: false })
        }
      })
      return () => {
        connectionGeneration++
        planGeneration++
        stopWatching()
        unsubscribe()
      }
    },

    addBlock(blockType, position) {
      const node = newNode(
        blockType,
        position,
        get().nodes.map((n) => n.id)
      )
      if (!node) return
      set({
        nodes: [...get().nodes.map((n) => ({ ...n, selected: false })), { ...node, selected: true }],
        selectedId: node.id
      })
      docChanged()
    },

    updateConfig(nodeId, config) {
      set({ nodes: get().nodes.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, config } } : n)) })
      docChanged()
    },

    setLabel(nodeId, label) {
      set({
        nodes: get().nodes.map((n) => {
          if (n.id !== nodeId) return n
          const { label: _old, ...data } = n.data
          return { ...n, data: label === '' ? data : { ...data, label } }
        })
      })
      docChanged(false)
    },

    removeNode(nodeId) {
      set({
        nodes: get().nodes.filter((n) => n.id !== nodeId),
        edges: get().edges.filter((e) => e.source !== nodeId && e.target !== nodeId),
        selectedId: get().selectedId === nodeId ? null : get().selectedId
      })
      docChanged()
    },

    select(nodeId) {
      set({ selectedId: nodeId })
    },

    onNodesChange(changes) {
      const nodes = applyNodeChanges(changes, get().nodes)
      const selected = nodes.filter((n) => n.selected)
      set({ nodes, selectedId: selected.length === 1 ? selected[0]!.id : null })
      // Selection and measurement changes are not edits to the document.
      if (changes.some((c) => c.type === 'remove')) docChanged()
      else if (changes.some((c) => c.type === 'position' && !c.dragging)) docChanged(false)
    },

    onEdgesChange(changes) {
      set({ edges: applyEdgeChanges(changes, get().edges) })
      if (changes.some((c) => c.type === 'remove')) docChanged()
    },

    onConnect(connection) {
      const { nodes, edges } = get()
      const { source, target } = connection
      if (!canConnect(nodes, edges, source, target, connection.targetHandle)) return
      // Into a switch, remember which of its two inputs this is.
      const intoSwitch =
        getBlock(nodes.find((n) => n.id === target)?.data.blockType ?? '')?.category === 'switch'
      const handle = intoSwitch ? switchHandleFor(edges, target, connection.targetHandle) : null
      const id = `${source}-${target}${handle === 'backup' ? '-backup' : ''}`
      set({ edges: addEdge({ id, source, target, ...(handle ? { targetHandle: handle } : {}) }, edges) })
      docChanged()
    },

    setMeta(patch) {
      set({ meta: { ...get().meta, ...patch } })
      docChanged(patch.settings !== undefined)
    },

    replaceDoc(doc) {
      set({ meta: doc.meta, nodes: doc.nodes, edges: doc.edges, selectedId: null })
      docChanged()
    },

    async apply(outputs) {
      if (!reviewedPlan(get()) || get().busy) return
      const expectedPlanId = get().plan?.planId
      invalidate()
      set({ busy: 'applying' })
      try {
        const result = await client.call('engine.apply', {
          expectedPlanId,
          doc: currentDoc(),
          ...(outputs ? { outputs } : {})
        })
        if (!result.ok) {
          const first = result.diagnostics.find((d) => d.severity === 'error')
          get().toast('error', first ? first.message : 'The pipeline could not be started')
        }
      } catch (err) {
        fail('Could not start the pipeline')(err)
      } finally {
        set({ busy: null })
        await replan()
      }
    },

    async setRunning(change) {
      if (!appliedCanvas(get()) || get().busy) return
      set({ busy: 'switching' })
      try {
        const result = await client.call('engine.setRunning', {
          ...change,
          expectedPlanId: get().snapshot?.planId
        })
        if (!result.ok) {
          const first = result.diagnostics.find((d) => d.severity === 'error')
          get().toast('error', first ? first.message : 'That could not be done')
        }
        // "Start all outputs" starts the ones that can start, and says which could not and why.
        for (const nodeId of result.skipped ?? []) {
          const why = result.diagnostics.find((d) => d.nodeId === nodeId)
          get().toast('warning', why ? `Not started. ${why.message}` : `${nodeId} was not started`)
        }
      } catch (err) {
        fail('Could not start or stop the block')(err)
      } finally {
        set({ busy: null })
        await replan()
      }
    },

    async stop(expectedPlanId) {
      if (!get().connected || get().busy) return
      set({ busy: 'stopping' })
      try {
        await client.call('engine.stop', { expectedPlanId })
      } catch (err) {
        fail('Could not stop the pipeline')(err)
      } finally {
        set({ busy: null })
        await replan()
      }
    },

    async restartWorker(workerId) {
      if (!appliedCanvas(get()) || get().busy) return
      const ok = await client
        .call('engine.restartWorker', { id: workerId, expectedPlanId: get().snapshot?.planId })
        .catch(fail('Could not restart'))
      if (ok === false)
        get().toast('warning', 'The worker changed. Check the running pipeline before restarting.')
    },

    async loadLogs(workerId) {
      try {
        const lines = await client.call('engine.logTail', { workerId, count: MAX_LOG_LINES })
        set({ logs: { ...get().logs, [workerId]: lines } })
      } catch {
        // The live stream of log lines still fills the panel; a missing backlog is not worth an error.
      }
    },

    async setSecret(id, value) {
      await client.call('secrets.set', { id, value }).catch(fail('Could not save the key'))
    },

    async deleteSecret(id) {
      await client.call('secrets.delete', { id }).catch(fail('Could not clear the key'))
    },

    async ingestAddress(nodeId) {
      try {
        return await client.call('ingest.address', { nodeId })
      } catch (err) {
        fail('Could not get the ingest address')(err)
        return null
      }
    },

    async listenerAddress(nodeId) {
      try {
        return await client.call('listener.address', { nodeId })
      } catch (err) {
        fail('Could not get the address')(err)
        return null
      }
    },

    preview(nodeId, sink) {
      return client.preview(nodeId, sink)
    },

    async listDevices() {
      try {
        return await client.call('devices.list', {})
      } catch (err) {
        fail('Could not list the devices')(err)
        return { supported: false, video: [], audio: [] }
      }
    },

    async probeSource(nodeId, blockType, config) {
      try {
        return await client.call('source.probe', { nodeId, type: blockType, config })
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Could not reach the engine' }
      }
    },

    async installFfmpeg() {
      try {
        set({ ffmpeg: await client.call('ffmpeg.install', {}) })
      } catch (err) {
        fail('Could not install FFmpeg')(err)
      }
    },

    setMonitorOn(on) {
      set({ monitorOn: on })
    },

    toast(severity, message) {
      const id = ++toastId
      // The same alert repeating (a destination retrying) should not stack up.
      const others = get().toasts.filter((t) => t.message !== message)
      set({ toasts: [...others.slice(-3), { id, severity, message }] })
      setTimeout(() => get().dismissToast(id), TOAST_MS)
    },

    dismissToast(id) {
      set({ toasts: get().toasts.filter((t) => t.id !== id) })
    }
  }
})

/** Diagnostics for one block, from the latest dry run and the last apply. */
export function diagnosticsFor(state: Pick<State, 'plan'>, nodeId: string) {
  return (state.plan?.diagnostics ?? []).filter((d) => d.nodeId === nodeId)
}
