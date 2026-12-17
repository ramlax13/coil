import { useEffect, useRef, useState } from 'react'
import { getBlock } from '@coil/blocks'
import type { NodeHealth } from '@coil/schema'
import { canSwitch, cleanLabel, MAX_LABEL } from '../model/doc'
import { duration, nodeLook, sparkline } from '../model/health'
import { appliedCanvas } from '../model/routing'
import { CATEGORY_LOOK } from '../model/summary'
import { useStore } from '../store'
import { ConfigForm } from './ConfigForm'
import { MonitorSection } from './Monitor'

const BUTTON =
  'rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50'
const SECTION = 'border-t border-slate-800 px-4 py-4'
const HEADING = 'mb-2.5 text-[11px] font-semibold tracking-wider text-slate-500 uppercase'

/** The right-hand panel: the selected block's status, settings and log, or the pipeline's settings. */
export function Inspector() {
  const selectedId = useStore((s) => s.selectedId)
  const node = useStore((s) => s.nodes.find((n) => n.id === s.selectedId))
  return (
    <aside className="flex w-88 shrink-0 flex-col overflow-y-auto border-l border-slate-800 bg-slate-950">
      {selectedId && node ? <BlockPanel key={selectedId} nodeId={selectedId} /> : <PipelinePanel />}
    </aside>
  )
}

function BlockPanel({ nodeId }: { nodeId: string }) {
  const node = useStore((s) => s.nodes.find((n) => n.id === nodeId))
  const health = useStore((s) => s.snapshot?.nodes[nodeId])
  const running = useStore(appliedCanvas)
  const diagnostics = useStore((s) => s.plan?.diagnostics)
  const removeNode = useStore((s) => s.removeNode)
  const setLabel = useStore((s) => s.setLabel)
  if (!node) return null
  const block = getBlock(node.data.blockType)
  if (!block) return <div className="p-4 text-sm text-red-300">Unknown block type: {node.data.blockType}</div>
  const mine = (diagnostics ?? []).filter((d) => d.nodeId === nodeId && !d.field)

  return (
    <>
      <header className="flex items-center gap-3 px-4 py-4">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-700/60 bg-slate-800 text-xl">
          {block.ui.icon}
        </div>
        <div className="min-w-0 flex-1">
          <input
            aria-label="Block name"
            title="Give this block a name of its own"
            value={node.data.label ?? ''}
            placeholder={block.ui.label}
            maxLength={MAX_LABEL}
            onChange={(e) => setLabel(nodeId, e.target.value)}
            className="-ml-1.5 w-full rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-sm font-semibold text-white placeholder:text-white hover:border-slate-700 focus:border-sky-500 focus:outline-none focus:placeholder:text-slate-600"
          />
          <p className={`truncate text-xs ${CATEGORY_LOOK[block.category].text}`}>
            {cleanLabel(node.data.label) ? `${block.ui.label} · ` : ''}
            <span className="font-mono">{nodeId}</span>
          </p>
        </div>
        <button type="button" className={BUTTON} onClick={() => removeNode(nodeId)}>
          Delete
        </button>
      </header>
      <p className="px-4 pb-4 text-xs text-slate-400">{block.ui.description}</p>

      {mine.length > 0 && (
        <div className="flex flex-col gap-1.5 px-4 pb-4">
          {mine.map((d, i) => (
            <p
              key={i}
              className={`rounded-md px-2.5 py-2 text-xs ${d.severity === 'error' ? 'bg-red-500/10 text-red-300' : 'bg-amber-500/10 text-amber-200'}`}
            >
              {d.message}
            </p>
          ))}
        </div>
      )}

      {running && health && <HealthSection health={health} />}
      {running && <MonitorSection nodeId={nodeId} />}
      {running &&
        (node.data.blockType === 'input.rtmpListen' || node.data.blockType === 'input.srtListen') && (
          <IngestSection nodeId={nodeId} />
        )}
      {running && node.data.blockType === 'output.srtListen' && <ListenerSection nodeId={nodeId} />}

      <section className={SECTION}>
        <h3 className={HEADING}>Settings</h3>
        <ConfigForm nodeId={nodeId} block={block} config={node.data.config} />
      </section>

      {running && health?.workerId && <LogSection workerId={health.workerId} />}
    </>
  )
}

function HealthSection({ health }: { health: NodeHealth }) {
  const restartWorker = useStore((s) => s.restartWorker)
  const setRunning = useStore((s) => s.setRunning)
  const busy = useStore((s) => s.busy !== null)
  const blockType = useStore((s) => s.nodes.find((n) => n.id === health.nodeId)?.data.blockType)
  // An encoder or an output can be stopped by itself; one that is off because what feeds it is
  // stopped has nothing of its own to start.
  const switchable = blockType !== undefined && canSwitch(blockType) && health.off !== 'upstream'
  const look = nodeLook(health)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const stats = health.stats
  const history = useStore((s) =>
    Object.hasOwn(s.history, health.nodeId) ? s.history[health.nodeId] : undefined
  )
  const rows: [string, string][] = []
  if (health.runningSince !== undefined && (health.state === 'running' || health.state === 'degraded'))
    rows.push(['Uptime', duration(now - health.runningSince)])
  if (stats?.fps) rows.push(['Frame rate', `${stats.fps.toFixed(1)} fps`])
  if (stats?.bitrateKbps) rows.push(['Bitrate', `${Math.round(stats.bitrateKbps)} kbps`])
  if (stats?.speed !== undefined) rows.push(['Speed', `${stats.speed.toFixed(2)}×`])
  if (stats?.dropFrames) rows.push(['Dropped frames', String(stats.dropFrames)])
  if (stats?.driftMs !== undefined) rows.push(['Drift', `${(stats.driftMs / 1000).toFixed(1)} s`])
  if (health.restarts) rows.push(['Restarts', String(health.restarts)])

  return (
    <section className={SECTION}>
      <h3 className={HEADING}>Status</h3>
      <div className="flex items-center gap-2">
        <span className={`h-2.5 w-2.5 rounded-full ${look.dot} ${look.pulse ? 'animate-pulse' : ''}`} />
        <span className={`text-sm font-medium ${look.text}`}>{look.label}</span>
        <span className="ml-auto flex gap-1.5">
          {switchable && (
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              title={
                health.off
                  ? 'Start this block'
                  : 'Stop this block. Stopping an encoder can interrupt downstream outputs.'
              }
              onClick={() => void setRunning(health.off ? { on: [health.nodeId] } : { off: [health.nodeId] })}
            >
              {health.off ? 'Start' : 'Stop'}
            </button>
          )}
          {health.workerId && (
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => void restartWorker(health.workerId!)}
            >
              Restart
            </button>
          )}
        </span>
      </div>
      {health.detail && <p className="mt-2 text-xs break-words text-slate-400">{health.detail}</p>}
      {rows.length > 0 && (
        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-slate-500">{label}</dt>
              <dd className="text-right font-mono text-slate-200">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {history && history.length > 1 && <BitrateGraph samples={history} />}
    </section>
  )
}

const GRAPH_WIDTH = 320
const GRAPH_HEIGHT = 44

/** Bitrate over the last few minutes. A dip to the floor is a restart or a stall, even a brief one. */
function BitrateGraph({ samples }: { samples: { at: number; kbps: number }[] }) {
  const values = samples.map((s) => s.kbps)
  const span = Math.round((samples[samples.length - 1]!.at - samples[0]!.at) / 1000)
  return (
    <figure className="mt-3">
      <svg
        viewBox={`0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="Bitrate history"
        className="h-11 w-full rounded-md border border-slate-800 bg-slate-900/60"
      >
        <polyline
          points={sparkline(values, GRAPH_WIDTH, GRAPH_HEIGHT)}
          fill="none"
          stroke="#38bdf8"
          strokeWidth="1.5"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <figcaption className="mt-1 flex justify-between text-[10px] text-slate-500">
        <span>Bitrate, last {duration(span * 1000)}</span>
        <span>peak {Math.round(Math.max(...values))} kbps</span>
      </figcaption>
    </figure>
  )
}

/** What to give a decoder or player so it can call in to this output. Shown only when asked for: it includes the key. */
function ListenerSection({ nodeId }: { nodeId: string }) {
  const listenerAddress = useStore((s) => s.listenerAddress)
  const [url, setUrl] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const copy = async (text: string) => {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <section className={SECTION}>
      <h3 className={HEADING}>Connect a receiver</h3>
      {url === null ? (
        <button
          type="button"
          className={BUTTON}
          onClick={() => void listenerAddress(nodeId).then((a) => setUrl(a?.url ?? null))}
        >
          Show the address
        </button>
      ) : (
        <div className="flex flex-col gap-2.5 text-xs">
          <div>
            <div className="mb-1 flex items-center justify-between text-slate-400">
              <span>SRT address (caller mode)</span>
              <button
                type="button"
                className="text-sky-400 hover:text-sky-300"
                onClick={() => void copy(url)}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <code className="block rounded-md border border-slate-800 bg-slate-900 px-2 py-1.5 break-all text-slate-200">
              {url}
            </code>
          </div>
          <p className="text-slate-500">
            It contains the access key. Any number of receivers can use it at once.
          </p>
          <button type="button" className={`${BUTTON} self-start`} onClick={() => setUrl(null)}>
            Hide
          </button>
        </div>
      )}
    </section>
  )
}

/** What to type into OBS (or any encoder) to send to this ingest block. Shown only when asked for: it includes the key. */
function IngestSection({ nodeId }: { nodeId: string }) {
  const ingestAddress = useStore((s) => s.ingestAddress)
  const [address, setAddress] = useState<{ server: string; streamKey: string } | null>(null)
  const [copied, setCopied] = useState('')
  const copy = async (label: string, text: string) => {
    await navigator.clipboard.writeText(text)
    setCopied(label)
    setTimeout(() => setCopied(''), 1500)
  }
  return (
    <section className={SECTION}>
      <h3 className={HEADING}>Connect your encoder</h3>
      {!address ? (
        <button type="button" className={BUTTON} onClick={() => void ingestAddress(nodeId).then(setAddress)}>
          Show connection details
        </button>
      ) : (
        <div className="flex flex-col gap-2.5 text-xs">
          {(
            [
              ['Server', address.server],
              ['Stream key', address.streamKey]
            ] as const
          )
            .filter(([, text]) => text)
            .map(([label, text]) => (
              <div key={label}>
                <div className="mb-1 flex items-center justify-between text-slate-400">
                  <span>{label}</span>
                  <button
                    type="button"
                    className="text-sky-400 hover:text-sky-300"
                    onClick={() => void copy(label, text)}
                  >
                    {copied === label ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <code className="block rounded-md border border-slate-800 bg-slate-900 px-2 py-1.5 break-all text-slate-200">
                  {text}
                </code>
              </div>
            ))}
          <button type="button" className={`${BUTTON} self-start`} onClick={() => setAddress(null)}>
            Hide
          </button>
        </div>
      )}
    </section>
  )
}

function LogSection({ workerId }: { workerId: string }) {
  const lines = useStore((s) => s.logs[workerId])
  const loadLogs = useStore((s) => s.loadLogs)
  const [open, setOpen] = useState(false)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open) void loadLogs(workerId)
  }, [open, workerId, loadLogs])
  useEffect(() => {
    if (open) end.current?.scrollIntoView({ block: 'nearest' })
  }, [open, lines?.length])

  return (
    <section className={SECTION}>
      <button
        type="button"
        className={`${HEADING} flex w-full items-center justify-between`}
        onClick={() => setOpen(!open)}
      >
        <span>Log</span>
        <span>{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="max-h-72 overflow-y-auto rounded-md border border-slate-800 bg-black/40 p-2 font-mono text-[11px] leading-relaxed text-slate-300">
          {(lines ?? []).length === 0 && <div className="text-slate-600">Nothing logged yet.</div>}
          {(lines ?? []).map((l, i) => (
            <div
              key={i}
              className={`break-all whitespace-pre-wrap ${l.stream === 'engine' ? 'text-sky-300/80' : ''}`}
            >
              {l.line}
            </div>
          ))}
          <div ref={end} />
        </div>
      )}
    </section>
  )
}

function PipelinePanel() {
  const meta = useStore((s) => s.meta)
  const setMeta = useStore((s) => s.setMeta)
  const commands = useStore((s) => s.plan?.commands)
  const secretsPersist = useStore((s) => s.secretsPersist)
  const [showCommands, setShowCommands] = useState(false)
  return (
    <>
      <header className="px-4 py-4">
        <h2 className="text-sm font-semibold text-white">Pipeline</h2>
        <p className="mt-1 text-xs text-slate-400">Select a block to see its status and settings.</p>
      </header>
      <section className={SECTION}>
        <h3 className={HEADING}>Settings</h3>
        <label className="flex items-start gap-2.5 text-sm text-slate-200">
          <input
            type="checkbox"
            checked={meta.settings.keepAliveOnSourceLoss}
            onChange={(e) =>
              setMeta({ settings: { ...meta.settings, keepAliveOnSourceLoss: e.target.checked } })
            }
            className="mt-0.5 h-4 w-4 accent-sky-500"
          />
          <span>
            Keep outputs alive when a source drops
            <span className="mt-1 block text-xs text-slate-500">
              Outputs fed by an Encoder show a "be right back" slate instead of disconnecting, and return to
              live video when the source comes back.
            </span>
          </span>
        </label>
      </section>
      <section className={SECTION}>
        <h3 className={HEADING}>Stream keys</h3>
        <p className="text-xs text-slate-400">
          Keys are never written into the pipeline file, so a saved or exported pipeline is safe to share.{' '}
          {secretsPersist
            ? 'They are stored encrypted on this computer.'
            : 'They are kept in memory only: you will need to enter them again after restarting the app.'}
        </p>
      </section>
      {commands && commands.length > 0 && (
        <section className={SECTION}>
          <button
            type="button"
            className={`${HEADING} flex w-full items-center justify-between`}
            onClick={() => setShowCommands(!showCommands)}
          >
            <span>What will run ({commands.length} processes)</span>
            <span>{showCommands ? '▾' : '▸'}</span>
          </button>
          {showCommands && (
            <div className="flex flex-col gap-3">
              {commands.map((c) => (
                <div key={c.id}>
                  <div className="mb-1 text-xs text-slate-300">{c.label}</div>
                  <code className="block max-h-40 overflow-y-auto rounded-md border border-slate-800 bg-black/40 p-2 text-[11px] leading-relaxed break-all text-slate-400">
                    {c.command.join(' ')}
                  </code>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </>
  )
}
