import { getBlock } from '@coil/blocks'

const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
const segments = (path: string): string[] => path.split(/[\\/]+/).filter(Boolean)
const baseName = (path: string): string => segments(path).pop() ?? path
/** The end of a folder path, which is the part that tells folders apart. */
const tail = (path: string): string => {
  const parts = segments(path)
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join('/')}`
}

/** The one line under a block's name on the canvas: what a glance should tell you about its settings. */
export function summarize(blockType: string, c: Record<string, unknown>): string {
  // Newer blocks describe themselves; the cases below are the ones that predate that.
  const own = getBlock(blockType)?.ui.summary
  if (own) return own(c)
  switch (blockType) {
    case 'input.file':
      return text(c.path) ? baseName(text(c.path)) : 'No file chosen'
    case 'input.rtmpListen':
      return `RTMP on port ${text(c.port) || '1935'}`
    case 'input.srtListen':
      return `SRT on port ${text(c.port) || '8890'}`
    case 'input.srtCaller':
    case 'output.srt':
      return text(c.host) ? `${text(c.host)}:${text(c.port)}` : 'No host set'
    case 'output.rtmp':
      return text(c.url).replace(/^rtmps?:\/\//, '') || 'No server set'
    case 'output.hls':
    case 'output.record':
      return text(c.dir) ? tail(text(c.dir)) : 'No folder chosen'
    default:
      return getBlock(blockType)?.ui.description ?? ''
  }
}

export const CATEGORY_LOOK = {
  input: {
    bar: 'bg-emerald-500',
    text: 'text-emerald-400',
    border: 'border-emerald-500/40',
    ring: 'border-emerald-400',
    handle: '#22c55e',
    title: 'Inputs'
  },
  switch: {
    bar: 'bg-cyan-500',
    text: 'text-cyan-400',
    border: 'border-cyan-500/40',
    ring: 'border-cyan-400',
    handle: '#06b6d4',
    title: 'Switching'
  },
  filter: {
    bar: 'bg-violet-500',
    text: 'text-violet-400',
    border: 'border-violet-500/40',
    ring: 'border-violet-400',
    handle: '#8b5cf6',
    title: 'Picture & sound'
  },
  process: {
    bar: 'bg-blue-500',
    text: 'text-blue-400',
    border: 'border-blue-500/40',
    ring: 'border-blue-400',
    handle: '#3b82f6',
    title: 'Encode'
  },
  output: {
    bar: 'bg-orange-500',
    text: 'text-orange-400',
    border: 'border-orange-500/40',
    ring: 'border-orange-400',
    handle: '#f97316',
    title: 'Outputs'
  }
} as const
