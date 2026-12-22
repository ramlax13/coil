import { ReactFlowProvider } from '@xyflow/react'
import { useEffect } from 'react'
import { Canvas } from './components/Canvas'
import { Inspector } from './components/Inspector'
import { Palette } from './components/Palette'
import { ChangesBar, DiagnosticsBar, FfmpegBar, HoldBar, Toasts } from './components/StatusBars'
import { Toolbar } from './components/Toolbar'
import { OutputStrip } from './components/Operations'
import { RehearsalBar } from './components/Rehearsal'
import { useStore } from './store'

export function App() {
  const start = useStore((s) => s.start)
  const loaded = useStore((s) => s.loaded)
  const connected = useStore((s) => s.connected)
  const docId = useStore((s) => s.meta.id)
  useEffect(() => start(), [start])

  if (!loaded) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-5 text-sm text-slate-400">
        <img src="/logo.svg" alt="Coil" className="h-10 w-auto" draggable={false} />
        {connected ? 'Loading…' : 'Connecting to the Coil engine…'}
      </div>
    )
  }
  return (
    <ReactFlowProvider>
      <div className="flex h-full flex-col">
        <Toolbar />
        <FfmpegBar />
        <OutputStrip />
        <HoldBar />
        <ChangesBar />
        <RehearsalBar key={docId} />
        <div className="flex min-h-0 flex-1">
          <Palette />
          <main className="flex min-w-0 flex-1 flex-col">
            <div className="min-h-0 flex-1">
              <Canvas />
            </div>
            <DiagnosticsBar />
          </main>
          <Inspector />
        </div>
        <Toasts />
      </div>
    </ReactFlowProvider>
  )
}
