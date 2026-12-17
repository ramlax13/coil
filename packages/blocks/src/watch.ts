import { z } from 'zod'
import type { Arg, ArgPart } from '@coil/schema'
import { defineBlock } from './define'

/** Used both by ffmpeg and by the standby qualification window. */
export const WATCH_FPS = 5

const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')

const after = (title: string, what: string, fallback: number) =>
  z
    .number()
    .int()
    .min(0)
    .max(600)
    .default(fallback)
    .meta({ title, description: `How long ${what} before the alarm is raised. 0 turns this check off` })

/** What counts as a fault, and for how long, before it is reported. A time of 0 turns that check off. */
export interface WatchSettings {
  blackAfterSec: number
  frozenAfterSec: number
  silentAfterSec: number
  silenceBelowDb: number
}

/**
 * The ffmpeg command that watches one hub stream for faults: decode, detect, discard. Used by the
 * Stream alarm block, and by a Backup switch that checks the main source or its standby.
 */
export function watchCommand(
  read: ArgPart,
  t: WatchSettings,
  requireBoth = false
): { argv: Arg[]; needs: string[] } {
  const video = [
    // Small and slow is enough to tell black from picture and still from moving, and keeps the
    // cost of watching to little more than the decode.
    `fps=${WATCH_FPS}`,
    'scale=320:-2',
    ...(t.blackAfterSec > 0
      ? [
          `blackdetect=d=${t.blackAfterSec}:pix_th=0.10`,
          // blackdetect itself reports a black stretch only once it is over. The marks it puts on the
          // frames say when it begins, so those are printed.
          'metadata=mode=print:key=lavfi.black_start',
          'metadata=mode=print:key=lavfi.black_end'
        ]
      : []),
    ...(t.frozenAfterSec > 0 ? [`freezedetect=n=0.003:d=${t.frozenAfterSec}`] : [])
  ]
  const audio = t.silentAfterSec > 0 ? [`silencedetect=n=${t.silenceBelowDb}dB:d=${t.silentAfterSec}`] : []
  return {
    argv: [
      // The detection filters speak at "info"; everything else in the engine runs quieter.
      ...['-loglevel', 'info'],
      // Decoded, not copied, so reading over RTSP is right here, as it is for an encoder.
      ...['-rtsp_transport', 'tcp', '-i'],
      [read],
      ...['-map', requireBoth ? '0:v:0' : '0:v:0?', '-map', requireBoth ? '0:a:0' : '0:a:0?'],
      ...['-vf', video.join(',')],
      ...(audio.length > 0 ? ['-af', audio.join(',')] : []),
      ...['-f', 'null', '-']
    ],
    needs: [
      ...(t.blackAfterSec > 0 ? ['filter:blackdetect', 'filter:metadata'] : []),
      ...(t.frozenAfterSec > 0 ? ['filter:freezedetect'] : []),
      ...(t.silentAfterSec > 0 ? ['filter:silencedetect'] : [])
    ]
  }
}

/**
 * Watches a stream and says when something is wrong with it that no process
 * would notice: a picture that has gone black or stopped moving, sound that
 * has gone quiet. Everything else in the pipeline carries such a stream
 * faithfully; this is the block that looks at it.
 *
 * It connects like an output but sends the stream nowhere. Its process decodes
 * the stream at a small size and a low frame rate, runs ffmpeg's detection
 * filters, and throws the result away; the engine reads what the filters say.
 */
export const streamAlarm = defineBlock({
  type: 'output.alarm',
  category: 'output',
  passive: true,
  ui: {
    label: 'Stream alarm',
    description:
      'Watch a stream and raise an alarm when the picture goes black or freezes, or the sound stops',
    icon: '🚨',
    summary: (c) => {
      const parts = [
        Number(c.blackAfterSec) > 0 ? `black ${text(c.blackAfterSec)} s` : '',
        Number(c.frozenAfterSec) > 0 ? `frozen ${text(c.frozenAfterSec)} s` : '',
        Number(c.silentAfterSec) > 0 ? `silent ${text(c.silentAfterSec)} s` : ''
      ].filter(Boolean)
      return parts.length > 0 ? `Alarm after: ${parts.join(' · ')}` : 'Every check is off'
    }
  },
  config: z.object({
    blackAfterSec: after('Black picture for (s)', 'the picture must stay black', 3),
    frozenAfterSec: after('Frozen picture for (s)', 'the picture must stay still', 5),
    silentAfterSec: after('No sound for (s)', 'the sound must stay below the level set', 5),
    silenceBelowDb: z.number().int().min(-90).max(-20).default(-50).meta({
      title: 'Counts as no sound below (dB)',
      description: 'Sound quieter than this is treated as silence. −50 ignores hiss and room tone'
    })
  }),
  plan(config, ctx) {
    const { argv, needs } = watchCommand(ctx.hub(ctx.upstream, 'rtsp', 'read'), config)
    return {
      worker: {
        label: 'Stream alarm',
        argv,
        restart: 'always',
        watch: true,
        alarmTiming: { blackAfterSec: config.blackAfterSec, frozenAfterSec: config.frozenAfterSec },
        needs
      }
    }
  }
})
