import { z } from 'zod'
import { defineBlock } from './define'
import type { Frame, PlanContext } from './define'
import {
  absolutePath,
  color,
  displayText,
  ffColor,
  filterPath,
  filterValue,
  placeAt,
  position,
  POSITION_LABELS
} from './fields'

// Filter blocks change the picture or the sound. None has a process of its own: the compiler hands
// each one's filters to the encoder downstream, which runs the whole chain in a single ffmpeg.

/** The output picture a graphic is sized against. The compiler always supplies it for a filter. */
function frameOf(ctx: PlanContext): Frame {
  if (!ctx.frame) throw new Error('needs an Encoder after it')
  return ctx.frame
}

const percentOf = (total: number, percent: number): number => Math.round((total * percent) / 100)
const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
const fileName = (path: unknown): string =>
  text(path)
    .split(/[\\/]+/)
    .filter(Boolean)
    .pop() ?? ''

// ----- picture: geometry -----

const CROP_KEEP = { center: 0.5, left: 0, right: 1, top: 0, bottom: 1 } as const

export const cropFilter = defineBlock({
  type: 'filter.crop',
  category: 'filter',
  ui: {
    label: 'Crop',
    description: 'Cut the picture to another shape, for example vertical 9:16 from a 16:9 source',
    icon: '✂️',
    summary: (c) => `${text(c.aspect)} · keep ${text(c.keep)}`
  },
  config: z.object({
    aspect: z.enum(['16:9', '9:16', '1:1', '4:3', '4:5', '21:9']).default('9:16').meta({
      title: 'Shape to cut out'
    }),
    keep: z
      .enum(['center', 'left', 'right', 'top', 'bottom'])
      .default('center')
      .meta({
        title: 'Part of the picture to keep',
        labels: { center: 'Centre', left: 'Left', right: 'Right', top: 'Top', bottom: 'Bottom' }
      })
  }),
  plan(config) {
    const [a, b] = config.aspect.split(':')
    const x = config.keep === 'left' || config.keep === 'right' ? CROP_KEEP[config.keep] : 0.5
    const y = config.keep === 'top' || config.keep === 'bottom' ? CROP_KEEP[config.keep] : 0.5
    return {
      filter: {
        // The largest rectangle of the wanted shape that fits in whatever arrives.
        video: [`crop=w='min(iw,ih*${a}/${b})':h='min(ih,iw*${b}/${a})':x='(iw-ow)*${x}':y='(ih-oh)*${y}'`],
        reshapes: true
      }
    }
  }
})

const ROTATIONS = {
  cw90: { label: 'Rotate 90° clockwise', filters: ['transpose=clock'], reshapes: true },
  ccw90: { label: 'Rotate 90° anticlockwise', filters: ['transpose=cclock'], reshapes: true },
  r180: { label: 'Rotate 180°', filters: ['hflip', 'vflip'], reshapes: false },
  hflip: { label: 'Mirror left to right', filters: ['hflip'], reshapes: false },
  vflip: { label: 'Flip upside down', filters: ['vflip'], reshapes: false }
} as const
type Rotation = keyof typeof ROTATIONS

export const rotateFilter = defineBlock({
  type: 'filter.rotate',
  category: 'filter',
  ui: {
    label: 'Rotate / flip',
    description: 'Turn the picture, or mirror it',
    icon: '🔄',
    summary: (c) =>
      typeof c.mode === 'string' && c.mode in ROTATIONS ? ROTATIONS[c.mode as Rotation].label : ''
  },
  config: z.object({
    mode: z
      .enum(['cw90', 'ccw90', 'r180', 'hflip', 'vflip'])
      .default('cw90')
      .meta({
        title: 'Change',
        labels: Object.fromEntries(Object.entries(ROTATIONS).map(([k, v]) => [k, v.label]))
      })
  }),
  plan(config) {
    const r = ROTATIONS[config.mode]
    return { filter: { video: [...r.filters], reshapes: r.reshapes } }
  }
})

export const deinterlaceFilter = defineBlock({
  type: 'filter.deinterlace',
  category: 'filter',
  ui: {
    label: 'Deinterlace',
    description: 'Turn an interlaced source (1080i, 576i, 480i) into whole frames. Put it first in the chain',
    icon: '🪥',
    summary: (c) => (c.rate === 'field' ? 'One frame per field (double rate)' : 'One frame per frame')
  },
  config: z.object({
    rate: z
      .enum(['frame', 'field'])
      .default('frame')
      .meta({
        title: 'Output',
        description: 'Per field doubles the frame rate (1080i50 becomes 50p) and keeps motion smooth',
        labels: { frame: 'One frame per frame', field: 'One frame per field (double rate)' }
      }),
    onlyFlagged: z.boolean().default(false).meta({
      title: 'Only frames marked as interlaced',
      description: 'Leave off unless the source mixes interlaced and progressive material'
    })
  }),
  plan(config) {
    const mode = config.rate === 'field' ? 'send_field' : 'send_frame'
    const deint = config.onlyFlagged ? 'interlaced' : 'all'
    return {
      filter: { video: [`bwdif=mode=${mode}:parity=auto:deint=${deint}`], needs: ['filter:bwdif'] }
    }
  }
})

// ----- picture: graphics -----

const placement = {
  position: position.meta({ title: 'Position', labels: POSITION_LABELS }),
  marginPercent: z.number().min(0).max(25).default(3).meta({
    title: 'Distance from the edge (%)',
    description: 'As a share of the picture height'
  })
}

export const imageFilter = defineBlock({
  type: 'filter.image',
  category: 'filter',
  ui: {
    label: 'Image overlay',
    description: 'Put a logo, watermark or frame over the picture. PNG with transparency works best',
    icon: '🖼️',
    summary: (c) => fileName(c.path) || 'No image chosen'
  },
  config: z.object({
    path: absolutePath.meta({ title: 'Image file', format: 'file' }),
    position: placement.position.default('top-right'),
    widthPercent: z.number().min(1).max(100).default(15).meta({
      title: 'Width (% of the picture)',
      description: '100 covers the full width, for a frame or lower third drawn at picture size'
    }),
    marginPercent: placement.marginPercent,
    opacityPercent: z.number().min(5).max(100).default(100).meta({ title: 'Opacity (%)' })
  }),
  plan(config, ctx) {
    const frame = frameOf(ctx)
    // Even, so the scaler never has to round a chroma row.
    const width = Math.max(2, Math.round(percentOf(frame.width, config.widthPercent) / 2) * 2)
    const at = placeAt(config.position, percentOf(frame.height, config.marginPercent), {
      frameW: 'W',
      frameH: 'H',
      itemW: 'w',
      itemH: 'h'
    })
    return {
      filter: {
        space: 'frame',
        overlay: {
          input: ['-i', config.path.replace(/\\/g, '/')],
          prepare: [
            `scale=${width}:-1`,
            'format=rgba',
            ...(config.opacityPercent < 100 ? [`colorchannelmixer=aa=${config.opacityPercent / 100}`] : [])
          ],
          // A still image is one frame: keep showing it for as long as the stream runs.
          place: `overlay=${at.x}:${at.y}:eof_action=repeat`
        }
      }
    }
  }
})

const lettering = {
  position: placement.position,
  sizePercent: z.number().min(1).max(50).default(5).meta({
    title: 'Text size (%)',
    description: 'Letter height as a share of the picture height'
  }),
  color: color.default('#ffffff').meta({ title: 'Colour', format: 'color' }),
  background: z.boolean().default(true).meta({ title: 'Dark box behind the text' }),
  marginPercent: placement.marginPercent,
  fontFile: absolutePath.optional().meta({
    title: 'Font file',
    description: 'A .ttf or .otf file. Leave empty for the system default',
    format: 'file'
  })
}

interface Lettering {
  position: z.infer<typeof position>
  sizePercent: number
  color: string
  background: boolean
  marginPercent: number
  fontFile?: string | undefined
}

/** A `drawtext` filter for already escaped text. `expand` turns on drawtext's own `%{…}` expansion. */
function drawText(escaped: string, expand: boolean, c: Lettering, frame: Frame): string {
  const size = Math.max(8, percentOf(frame.height, c.sizePercent))
  const at = placeAt(c.position, percentOf(frame.height, c.marginPercent), {
    frameW: 'w',
    frameH: 'h',
    itemW: 'text_w',
    itemH: 'text_h'
  })
  return [
    `drawtext=text=${escaped}`,
    ...(expand ? [] : ['expansion=none']),
    `fontsize=${size}`,
    `fontcolor=${ffColor(c.color)}`,
    `x=${at.x}`,
    `y=${at.y}`,
    ...(c.background
      ? ['box=1', `boxcolor=${ffColor('#000000', 0.55)}`, `boxborderw=${Math.round(size * 0.35)}`]
      : []),
    // Without a font file, ask for Arial by name. ffmpeg's own default on Windows is an oddly spaced
    // CJK face; Arial is on Windows and macOS, and fontconfig substitutes a metric-compatible sans on Linux.
    ...(c.fontFile ? [`fontfile=${filterPath(c.fontFile)}`] : ['font=Arial'])
  ].join(':')
}

export const textFilter = defineBlock({
  type: 'filter.text',
  category: 'filter',
  ui: {
    label: 'Text overlay',
    description: 'Draw a line of text on the picture: a title, a notice, a channel name',
    icon: '🔤',
    summary: (c) => text(c.text) || 'No text set'
  },
  config: z.object({
    text: displayText.meta({ title: 'Text' }),
    ...lettering,
    position: lettering.position.default('bottom-left')
  }),
  plan(config, ctx) {
    return {
      filter: {
        space: 'frame',
        // Expansion off: a % or a backslash the user typed is drawn as typed.
        video: [drawText(filterValue(config.text), false, config, frameOf(ctx))],
        needs: ['filter:drawtext']
      }
    }
  }
})

// strftime patterns. Colons are escaped because drawtext splits its %{…} arguments on them.
const CLOCK_FORMATS = {
  '24h': { label: '14:05:09', pattern: '%H\\:%M\\:%S' },
  '12h': { label: '02:05:09 PM', pattern: '%I\\:%M\\:%S %p' },
  date: { label: '2026-03-01 14:05:09', pattern: '%Y-%m-%d %H\\:%M\\:%S' }
} as const

export const clockFilter = defineBlock({
  type: 'filter.clock',
  category: 'filter',
  ui: {
    label: 'Clock',
    description: "Burn this computer's time of day into the picture, for monitoring and measuring delay",
    icon: '🕒',
    summary: (c) => `Time of day · ${text(c.position).replace('-', ' ')}`
  },
  config: z.object({
    format: z
      .enum(['24h', '12h', 'date'])
      .default('24h')
      .meta({
        title: 'Format',
        labels: Object.fromEntries(Object.entries(CLOCK_FORMATS).map(([k, v]) => [k, v.label]))
      }),
    ...lettering,
    position: lettering.position.default('top-right'),
    sizePercent: lettering.sizePercent.default(4)
  }),
  plan(config, ctx) {
    const clock = `%{localtime:${CLOCK_FORMATS[config.format].pattern}}`
    return {
      filter: {
        space: 'frame',
        video: [drawText(filterValue(clock), true, config, frameOf(ctx))],
        needs: ['filter:drawtext']
      }
    }
  }
})

// ----- picture: colour -----

export const colorFilter = defineBlock({
  type: 'filter.color',
  category: 'filter',
  ui: {
    label: 'Colour adjust',
    description: 'Brightness, contrast, saturation and gamma',
    icon: '🎨',
    summary: (c) =>
      `Brightness ${text(c.brightness)} · contrast ${text(c.contrast)}% · saturation ${text(c.saturation)}%`
  },
  config: z.object({
    brightness: z.number().min(-100).max(100).default(0).meta({
      title: 'Brightness',
      description: '−100 to 100. 0 leaves it unchanged'
    }),
    contrast: z.number().min(0).max(200).default(100).meta({ title: 'Contrast (%)' }),
    saturation: z.number().min(0).max(300).default(100).meta({
      title: 'Saturation (%)',
      description: '0 is black and white'
    }),
    gamma: z.number().min(0.1).max(10).default(1).meta({ title: 'Gamma' })
  }),
  plan(config) {
    const { brightness: b, contrast: c, saturation: s, gamma: g } = config
    return {
      filter: { video: [`eq=brightness=${b / 100}:contrast=${c / 100}:saturation=${s / 100}:gamma=${g}`] }
    }
  }
})

const REC709 = 'setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv'
const COLOR_SOURCES = {
  bt601: 'SD video (BT.601)',
  bt709: 'HD video (BT.709)',
  hdr10: 'HDR10 (BT.2020, PQ)',
  hlg: 'HLG (BT.2020, hybrid log-gamma)'
} as const

export const colorSpaceFilter = defineBlock({
  type: 'filter.colorSpace',
  category: 'filter',
  ui: {
    label: 'Colour space',
    description: 'Convert SD, full-range or HDR video to standard HD colour (BT.709, limited range)',
    icon: '🌈',
    summary: (c) =>
      `${typeof c.source === 'string' && c.source in COLOR_SOURCES ? COLOR_SOURCES[c.source as keyof typeof COLOR_SOURCES] : ''} → BT.709`
  },
  config: z.object({
    source: z.enum(['bt601', 'bt709', 'hdr10', 'hlg']).default('bt601').meta({
      title: 'The source is',
      description: 'HDR is tone-mapped down to standard range, which is heavy on the CPU above 1080p',
      labels: COLOR_SOURCES
    }),
    range: z
      .enum(['limited', 'full'])
      .default('limited')
      .meta({
        title: 'Source range',
        description: 'Cameras and broadcast use limited. Screen captures and some webcams use full',
        labels: { limited: 'Limited (16–235)', full: 'Full (0–255)' }
      })
  }),
  plan(config) {
    const range = config.range === 'full' ? 'pc' : 'tv'
    if (config.source === 'bt601' || config.source === 'bt709') {
      return {
        filter: {
          video: [
            `scale=in_color_matrix=${config.source}:out_color_matrix=bt709:in_range=${range}:out_range=tv`,
            REC709
          ]
        }
      }
    }
    const transfer = config.source === 'hdr10' ? 'smpte2084' : 'arib-std-b67'
    return {
      filter: {
        // To linear light, to BT.709 primaries, tone-map the highlights, back to a BT.709 signal.
        video: [
          `zscale=tin=${transfer}:min=bt2020nc:pin=bt2020:rin=${range}:t=linear:npl=100:p=bt2020:m=bt2020nc`,
          'format=gbrpf32le',
          'zscale=p=bt709',
          'tonemap=tonemap=hable:desat=0',
          'zscale=t=bt709:m=bt709:r=tv',
          'format=yuv420p',
          REC709
        ],
        needs: ['filter:zscale', 'filter:tonemap']
      }
    }
  }
})

export const lutFilter = defineBlock({
  type: 'filter.lut',
  category: 'filter',
  ui: {
    label: 'LUT',
    description: 'Apply a 3D look-up table, for example a camera log-to-Rec.709 conversion or a look',
    icon: '🎞️',
    summary: (c) => fileName(c.path) || 'No LUT chosen'
  },
  config: z.object({
    path: absolutePath
      .regex(/\.(cube|3dl|dat|m3d|csp)$/i, 'Must be a .cube, .3dl, .dat, .m3d or .csp file')
      .meta({ title: 'LUT file', format: 'file' })
  }),
  plan(config) {
    return {
      filter: {
        video: [`lut3d=file=${filterPath(config.path)}:interp=tetrahedral`],
        needs: ['filter:lut3d']
      }
    }
  }
})

// ----- sound -----

export const audioLevelFilter = defineBlock({
  type: 'filter.audioLevel',
  category: 'filter',
  ui: {
    label: 'Audio level',
    description: 'Turn the sound up or down, or mute it',
    icon: '🔊',
    summary: (c) => (c.mute === true ? 'Muted' : `${Number(c.gainDb) > 0 ? '+' : ''}${text(c.gainDb)} dB`)
  },
  config: z.object({
    gainDb: z.number().min(-60).max(30).default(0).meta({
      title: 'Gain (dB)',
      description: '6 dB doubles the level; −6 dB halves it'
    }),
    mute: z.boolean().default(false).meta({ title: 'Mute' })
  }),
  plan(config) {
    return { filter: { audio: [config.mute ? 'volume=0' : `volume=${config.gainDb}dB`] } }
  }
})

const LOUDNESS_TARGETS = {
  '-14': '−14 LUFS (YouTube, Twitch)',
  '-16': '−16 LUFS (podcasts, mobile)',
  '-23': '−23 LUFS (EBU R 128 broadcast)',
  '-24': '−24 LKFS (ATSC A/85 broadcast)'
}

export const loudnessFilter = defineBlock({
  type: 'filter.loudness',
  category: 'filter',
  ui: {
    label: 'Loudness',
    description: 'Hold the sound at a standard loudness, so quiet and loud sources come out even',
    icon: '📶',
    summary: (c) => LOUDNESS_TARGETS[text(c.target) as keyof typeof LOUDNESS_TARGETS] ?? ''
  },
  config: z.object({
    target: z.literal([-14, -16, -23, -24]).default(-14).meta({
      title: 'Target loudness',
      description: 'Looks ahead to avoid pumping, which adds about 3 seconds of delay to this stream',
      labels: LOUDNESS_TARGETS
    })
  }),
  plan(config) {
    return {
      filter: {
        // Single-pass EBU R 128 with a −1.5 dBTP ceiling. The encoder resamples its 192 kHz output.
        audio: [`loudnorm=I=${config.target}:TP=-1.5:LRA=11`],
        needs: ['filter:loudnorm']
      }
    }
  }
})

export const audioDelayFilter = defineBlock({
  type: 'filter.audioDelay',
  category: 'filter',
  ui: {
    label: 'Audio delay',
    description: 'Hold the sound back to line it up with a picture that arrives late (lip sync)',
    icon: '⏱️',
    summary: (c) => `${text(c.delayMs)} ms`
  },
  config: z.object({
    delayMs: z.number().int().min(1).max(10000).default(100).meta({ title: 'Delay (ms)' })
  }),
  plan(config) {
    return { filter: { audio: [`adelay=delays=${config.delayMs}:all=1`] } }
  }
})

const CHANNEL_MODES = {
  mono: { label: 'Mix to mono (both ears)', pan: 'c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1' },
  left: { label: 'Left channel to both', pan: 'c0=c0|c1=c0' },
  right: { label: 'Right channel to both', pan: 'c0=c1|c1=c1' },
  swap: { label: 'Swap left and right', pan: 'c0=c1|c1=c0' },
  pair34: { label: 'Use channels 3 and 4', pan: 'c0=c2|c1=c3' },
  pair56: { label: 'Use channels 5 and 6', pan: 'c0=c4|c1=c5' },
  pair78: { label: 'Use channels 7 and 8', pan: 'c0=c6|c1=c7' }
} as const
type ChannelMode = keyof typeof CHANNEL_MODES

export const audioChannelsFilter = defineBlock({
  type: 'filter.audioChannels',
  category: 'filter',
  ui: {
    label: 'Audio channels',
    description: 'Mix to mono, fix a one-sided microphone, or pick a stereo pair from a multi-channel feed',
    icon: '🎚️',
    summary: (c) =>
      typeof c.mode === 'string' && c.mode in CHANNEL_MODES ? CHANNEL_MODES[c.mode as ChannelMode].label : ''
  },
  config: z.object({
    mode: z
      .enum(['mono', 'left', 'right', 'swap', 'pair34', 'pair56', 'pair78'])
      .default('mono')
      .meta({
        title: 'Output',
        labels: Object.fromEntries(Object.entries(CHANNEL_MODES).map(([k, v]) => [k, v.label]))
      })
  }),
  plan(config) {
    return { filter: { audio: [`pan=stereo|${CHANNEL_MODES[config.mode].pan}`] } }
  }
})
