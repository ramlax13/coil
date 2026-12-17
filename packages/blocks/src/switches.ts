import { z } from 'zod'
import { defineBlock } from './define'

const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')

const MODE_LABELS = {
  auto: 'Automatic: use the backup when the main source is lost',
  main: 'Stay on the main source',
  backup: 'Stay on the backup source'
} as const

/**
 * Two sources in, one out: the main source while it is there, the backup when
 * it is not.
 *
 * Like a picture or sound block it has no process and no hub stream of its
 * own. Whatever reads from it is pointed at one source or the other by the
 * engine, which watches both and restarts just that reader when it changes
 * its mind. Behind an Encoder that restart is covered by the fallback slate
 * and the outputs never notice.
 */
export const failoverSwitch = defineBlock({
  type: 'switch.failover',
  category: 'switch',
  ui: {
    label: 'Backup switch',
    description: 'Take a main source, and switch to a backup source by itself when the main one is lost',
    icon: '🔀',
    summary: (c) =>
      c.mode === 'main'
        ? 'Held on main'
        : c.mode === 'backup'
          ? 'Held on backup'
          : `Backup after ${text(c.switchAfterSec)} s · back after ${text(c.returnAfterSec)} s`
  },
  config: z.object({
    mode: z.enum(['auto', 'main', 'backup']).default('auto').meta({
      title: 'Source',
      description:
        'Holding a source also works as a manual switch: it can be changed while the pipeline runs',
      labels: MODE_LABELS
    }),
    switchAfterSec: z.number().int().min(1).max(120).default(3).meta({
      title: 'Switch to backup after (s)',
      description: 'How long the main source must be gone first, so a brief hiccup does not cause a switch'
    }),
    returnAfterSec: z.number().int().min(0).max(600).default(10).meta({
      title: 'Return to main after (s)',
      description: 'How long the main source must be back and steady before returning to it'
    }),
    switchOnFaults: z.boolean().default(false).meta({
      title: 'Also switch on a bad picture or sound',
      description:
        'Treat the main source as lost while its picture is black or frozen or its sound is silent, even though it is still connected. Costs one extra decode of the main source'
    }),
    verifyBackup: z.boolean().default(false).meta({
      title: 'Check the backup before switching',
      description:
        'Require moving video and sound before an automatic switch. A black, frozen or silent backup stays unavailable. Uses one extra decode. Leave off for a still or silent standby.'
    }),
    faultAfterSec: z.number().int().min(1).max(120).default(5).meta({
      title: 'Bad picture or sound for (s)',
      description: 'How long the picture must be black or still, or the sound silent, to count'
    })
  }),
  plan(config) {
    const watch = {
      blackAfterSec: config.faultAfterSec,
      frozenAfterSec: config.faultAfterSec,
      silentAfterSec: config.faultAfterSec,
      silenceBelowDb: -50
    }
    return {
      switch: {
        mode: config.mode,
        switchAfterSec: config.switchAfterSec,
        returnAfterSec: config.returnAfterSec,
        ...(config.switchOnFaults ? { watch } : {}),
        ...(config.verifyBackup ? { watchBackup: watch } : {})
      }
    }
  }
})
