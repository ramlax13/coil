import { useEffect, useRef, useState } from 'react'
import type { ProbeReply } from '@coil/schema'
import { chosenOrder, describeTrack, describeVideo, toggleTrack, trackNotes } from '../model/tracks'
import { useStore } from '../store'

const BUTTON =
  'rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50'

interface Props {
  nodeId: string
  blockType: string
  config: Record<string, unknown>
  /** The field this picker fills in. */
  fieldKey: string
  onChange: (value: string) => void
}

/**
 * Lists the audio tracks a source actually holds, so they can be chosen by
 * clicking instead of by knowing that Spanish is track 2. The host does the
 * looking; this only shows what it found and edits the field's text.
 */
export function TrackPicker({ nodeId, blockType, config, fieldKey, onChange }: Props) {
  const probeSource = useStore((s) => s.probeSource)
  const [reply, setReply] = useState<ProbeReply | null>(null)
  const [looking, setLooking] = useState(false)

  // What was found describes one source. Once the address or file changes, it describes another.
  const sourceKey = JSON.stringify({ ...config, [fieldKey]: undefined })
  const latestKey = useRef(sourceKey)
  latestKey.current = sourceKey
  useEffect(() => {
    setReply(null)
    setLooking(false)
  }, [sourceKey])

  const detect = async () => {
    setLooking(true)
    const key = sourceKey
    const result = await probeSource(nodeId, blockType, config)
    // The settings may have changed while the source was answering.
    if (key !== latestKey.current) return
    setReply(result)
    setLooking(false)
  }

  const value = config[fieldKey]
  const tracks = reply?.ok ? reply.source.audio : []
  const order = chosenOrder(value, tracks)
  const notes = reply?.ok ? trackNotes(value, tracks) : []

  return (
    <div className="mt-2 flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <button type="button" className={BUTTON} disabled={looking} onClick={() => void detect()}>
          {looking ? 'Looking…' : reply ? 'Detect again' : 'Detect tracks'}
        </button>
        {looking && <span className="text-xs text-slate-500">Asking the source what it holds</span>}
      </div>

      {reply && !reply.ok && <p className="text-xs text-red-400">{reply.error}</p>}

      {reply?.ok && (
        <div className="rounded-md border border-slate-800 bg-slate-900/60 p-2">
          {reply.source.video && (
            <p className="mb-1.5 text-xs text-slate-400">Picture: {describeVideo(reply.source.video)}</p>
          )}
          {tracks.length === 0 ? (
            <p className="text-xs text-slate-400">This source has no sound.</p>
          ) : (
            <ul className="flex flex-col gap-1" aria-label="Audio tracks in this source">
              {tracks.map((track) => {
                const place = order.get(track.position)
                return (
                  <li key={track.position}>
                    <button
                      type="button"
                      aria-pressed={place !== undefined}
                      title={place === undefined ? 'Bring this track in' : 'Leave this track out'}
                      onClick={() => onChange(toggleTrack(value, track))}
                      className={`flex w-full items-start gap-2 rounded-md border px-2 py-1.5 text-left text-xs ${
                        place === undefined
                          ? 'border-slate-800 text-slate-400 hover:border-slate-600'
                          : 'border-sky-600 bg-sky-950/40 text-slate-100'
                      }`}
                    >
                      <span className="w-12 shrink-0 font-mono text-slate-300">Track {track.position}</span>
                      <span className="w-8 shrink-0 font-mono text-sky-300">{track.language ?? '—'}</span>
                      <span className="min-w-0 flex-1">
                        {describeTrack(track)}
                        {track.title ? ` · ${track.title}` : ''}
                      </span>
                      {place !== undefined && (
                        <span className="shrink-0 text-right text-[10px] text-sky-300">sent as {place}</span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {notes.map((note) => (
            <p key={note} className="mt-1.5 text-xs text-amber-400">
              {note}
            </p>
          ))}
          {reply.source.video?.closedCaptions && (
            <p className="mt-1.5 text-xs text-slate-400">
              Closed captions are embedded in the picture. They pass through outputs and Encoders. An Encoder
              set to a lower frame rate than the source drops some caption data.
            </p>
          )}
          {reply.source.subtitles.length > 0 && (
            <p className="mt-1.5 text-xs text-slate-500">
              Also {reply.source.subtitles.length === 1 ? 'a subtitle track' : 'subtitle tracks'} (
              {reply.source.subtitles.map((s) => s.language ?? s.codec).join(', ')}), which are not carried
              yet.
            </p>
          )}
        </div>
      )}
    </div>
  )
}
