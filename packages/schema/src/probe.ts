import { z } from 'zod'

/**
 * What a source holds, as found by asking it: the tracks a user can choose
 * among before a pipeline is started.
 */

export const SourceAudioTrackSchema = z.object({
  /** 1 for the source's first audio track: the number an input's "Audio tracks" setting takes. */
  position: z.number().int().min(1),
  codec: z.string(),
  channels: z.number().int().optional(),
  /** `stereo`, `5.1` and so on, where the source says. */
  layout: z.string().optional(),
  sampleRate: z.number().int().optional(),
  /** The label a track can be picked by, lower case (`eng`). */
  language: z.string().optional(),
  title: z.string().optional(),
  /** MPEG-TS PID, where the container has one. */
  pid: z.number().int().optional()
})
export type SourceAudioTrack = z.infer<typeof SourceAudioTrackSchema>

export const SourceProbeSchema = z.object({
  video: z
    .object({
      codec: z.string(),
      width: z.number().int(),
      height: z.number().int(),
      fps: z.number().optional(),
      /** The video carries embedded closed captions (CEA-608/708). */
      closedCaptions: z.boolean().optional()
    })
    .optional(),
  audio: z.array(SourceAudioTrackSchema),
  /** Subtitle and caption tracks. Listed so the user can see them; nothing carries them yet. */
  subtitles: z.array(z.object({ codec: z.string(), language: z.string().optional() }))
})
export type SourceProbe = z.infer<typeof SourceProbeSchema>

/** A failed probe is an answer, not an exception: "the camera did not respond" is what the user needs to read. */
export const ProbeReplySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), source: SourceProbeSchema }),
  z.object({ ok: z.literal(false), error: z.string() })
])
export type ProbeReply = z.infer<typeof ProbeReplySchema>

/** Cameras, capture cards and audio inputs found on this computer: the names a capture input takes. */
export const CaptureDevicesSchema = z.object({
  /** False where this system's capture devices cannot be reached yet (anything but Windows, for now). */
  supported: z.boolean(),
  video: z.array(z.string()),
  audio: z.array(z.string())
})
export type CaptureDevices = z.infer<typeof CaptureDevicesSchema>
