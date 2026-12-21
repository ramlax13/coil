import { AUDIO_SAMPLE_RATE } from './fields'

/**
 * With arrival timestamps a pause can give many intact AAC frames the
 * same arrival timestamp. Resampling directly against that clock inserts a hole
 * and then discards audio as the queued frames catch up. Using sample count
 * alone would lose real gaps and let independent input clocks drift apart.
 *
 * Track the difference between input timestamps and the audio sample clock.
 * SRT/UDP contribution paths carry media timestamps, other paths use wall time.
 * FFmpeg's asetpts has ten numeric registers per filter, local to each track.
 * 0 = elapsed time, 1 = observed offset, 2 = previous elapsed time,
 * 3 = candidate offset, 4 = candidate since, 5 = accepted offset.
 */
const newCandidate = 'st(3,ld(1));st(4,ld(0))'
// A step needs 90 ms of observations within 30 ms of the candidate. Smooth
// ordinary jitter, but pass a confirmed jump through in full for hard correction.
const accept = 'st(5,if(gt(abs(ld(1)-ld(5)),0.03),ld(1),ld(5)+0.12*(ld(1)-ld(5))))'
const observe = `if(gt(abs(ld(1)-ld(3)),0.03),${newCandidate},if(gte(ld(0)-ld(4),0.09),${accept}))`

const clock = [
  'st(0,(PTS-STARTPTS)*TB)',
  'st(1,ld(0)-N/SR)',
  // A frame delivered in less than half its duration is draining a queue.
  // Count its samples, but don't use it to steer the clock.
  `if(gte(ld(0)-ld(2),NB_SAMPLES/SR*0.5),${observe})`,
  'st(2,ld(0))',
  'STARTPTS+round((N/SR+ld(5))/TB)'
].join(';')

export const programAudio = [
  `asetpts='${clock}'`,
  // Ignore the first 6 ms of error, slew by up to 96 samples per second, and
  // allow padding or trimming for a confirmed displacement of at least 55 ms.
  `aresample=${AUDIO_SAMPLE_RATE}:async=96:min_hard_comp=0.055:min_comp=0.006`,
  // The resampler already corrected the sample count. Stamp those samples
  // contiguously, preserving the first PTS and the track's offset from video.
  'asetpts=STARTPTS+round(N/SR/TB)'
] as const
