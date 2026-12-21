# Rehearse a contribution failure on Windows

Start with a moving picture and a known tone. Take away the main sender while three receivers are
watching. Check which source they actually see and hear, how long it takes and whether the standby
is safe to use. Then restore main and check that Coil waits before returning.

This is a local engineering rehearsal for the alpha. Keep an independent transmission path and an
operator at the receiving end before using a new build on a show.

## Try the desktop controls

After [setup](../README.md#quick-start), open Coil with `npm.cmd run desktop`. On an empty, stopped
canvas, choose **Load failover demo**. Alternatively, open [the sample](../examples/failover-rehearsal.json)
and select **Program**. No source starts until you press Start.

1. Press **Start**. Check the colour bars and both meters. Wait for the moving standby to qualify.
2. Press **Cut main**. This stops the Main encoder. Observe the two-second loss hold, the amber route
   to Program, the moving standby picture and the stereo levels.
3. Press **Restore main**. Watch the switch wait for four steady seconds of main before returning.
4. Press **Stop**. The demo uses a passive alarm as its only output. The hands-on test checks the
   switch and monitor. Use the receiver test below to measure actual network outputs.

Editing the blocks or connections removes the rehearsal controls. Check the pipeline and its
destinations before starting an edited copy.

## Run the loopback test

Use Node.js 22.12 or newer, FFmpeg and FFprobe from the same build, and a checkout with the lockfile.
The Windows tests use an FFmpeg build with libx264, AAC, SRT and the detection filters. Run these commands
in PowerShell from the project root. The first two prepare the checkout.

```powershell
npm.cmd ci
npm.cmd run fetch-binaries
npm.cmd run demo:contribution
```

The default test encodes 1280 × 720 at 59.94 fps in software. It uses temporary keys, local receivers
and generated signals. It opens no camera, microphone or desktop capture. You can also run a smaller
test, simulate a silent UDP source, or make repeated cuts at 1080p.

```powershell
npm.cmd run demo:contribution -- --profile 360p
npm.cmd run demo:contribution -- --primary udp --profile 720p
npm.cmd run demo:contribution -- --profile 1080p --cycles 3
```

| Point     | What you should see                                                                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Main      | SRT caller, moving pattern with red reference patch and 440 Hz tone                                                                                      |
| Standby   | RTMP publisher, moving pattern with blue reference patch and 1 kHz tone                                                                                  |
| Take      | Automatic after two seconds of main loss, once the standby has qualified                                                                                 |
| Return    | Four seconds of observed main readiness before the switch goes back                                                                                      |
| Program   | One H.264 encode with AAC at 48 kHz, then independent RTMP, SRT and UDP senders                                                                          |
| Receivers | RTMP and SRT terminate on a second MediaMTX instance. Independent decoders read those paths over RTMP. A UDP socket checks and decodes MPEG-TS directly. |

Receiver timing starts when the test removes the main sender. Picture time is the first frame in a
verified run of the new colour. Tone time is measured in half-second windows. An additional flashing
mark tests motion. A separate check decodes clips and inspects the program table. Service 7 has PMT PID
480, video and PCR PID 481, and English audio PID 482. A receiver can buffer media, so the output process
can stay up while the picture pauses.

In each stable state the test compares a green marker to a change in the tone level. Both run for
one second every three seconds. The signed values are audio timestamp minus picture timestamp in
milliseconds. A negative value means sound leads. The test needs at least two consecutive matched
edges per path. It rejects ambiguous markers and offsets outside ±100 ms. This lab limit includes
one frame of picture cadence and 10 ms audio windows. A periodic reference cannot distinguish a
whole three-second slip. Check sync during the cut and at the far end with independent equipment.

The rehearsal fails if the automatic selection takes five seconds or more, a stable backup picture
starts at seven seconds or later, a sender restarts, the UDP receive gap reaches five seconds, or the
program fails the media and continuity checks. These are local regression limits. Set tighter limits
where required by the receiving network. Read the measured gaps even when the run passes.

## Interrupt one destination

Run `npm.cmd run test:network` to exercise two independent faults on loopback. There is no firewall
change. Neither test opens a capture device or needs access to a platform account.

1. **Blocked RTMP receiver.** A relay stops reading but leaves its TCP socket open. The sender can
   continue filling socket buffers for a while. The test times both the wait since the relay stopped
   reading and the wait since FFmpeg last advanced. It checks the stall indication, the 10-second
   watchdog target, a single restart and new bytes after the relay reopens.
2. **Impaired SRT destination.** A local UDP relay requests 10–18 ms of delay in each direction. It
   drops every 97th forward datagram of at least 1,000 bytes, plus pairs at counts 500–501, 1000–1001
   and so on. The receiver must sustain the moving reference picture and 440 Hz tone without a sender
   restart. The relay then blocks all SRT traffic for at least 15 seconds. Coil must report a retry,
   the receiver must lose the stream and the program must return after the relay reopens.

The RTMP and UDP decoders stay connected during the SRT outage. Only the SRT read path gets a fresh
decoder, after at least 64,000 bytes reach the platform. Recovery times include that join. An audio
reading represents half a second of PCM. Packet counts exclude small datagrams during the loss phase.
The relay's timer requests are not measurements of network latency.

The SRT test uses 360p29.97 by default. To run the same test at 720p59.94 or 1080p59.94, launch
`npm.cmd run test:network` with `COIL_TEST_PROFILE` set to `720p` or `1080p` in a separate PowerShell
session. Record the measured times alongside the host load and receiver versions.

## Use a recording as standby

Choose a finished local file, click **Detect tracks** and confirm both the order and number of audio
tracks against the main source. The File block checks the header, including MPEG-TS recordings with AAC.
If two tracks use the same language code, select by number. Verify the actual output before taking it.

For a video-only standby, Coil blocks Start and Apply until you explicitly enable **Supply silent
stereo for video-only files** with **Audio tracks** set to `1`. This adds silence for a one-track
layout. A standby that must pass a sound check needs real audio. A header inspection cannot detect a
corrupt section later in the recording. Play the complete file before relying on it.

## Set up a staffed rehearsal

Open [the Windows example](../examples/windows-contribution.json) in the editor. It uses loopback addresses
and fixed ports so two test senders and three test receivers can be attached by hand. The command above
creates its own endpoints on available ports. Run one rehearsal at a time on a machine with headroom.

| Role          | Example endpoint or setting                                                              |
| ------------- | ---------------------------------------------------------------------------------------- |
| Main sender   | SRT caller to UDP port 19001 using the address supplied by the SRT input                 |
| Backup sender | RTMP to TCP port 11935 using both the server and stream key from the RTMP input          |
| SRT receiver  | Listener on UDP port 19002 with stream ID `publish:live/program-srt`                     |
| RTMP receiver | Server on TCP port 11936 at `/live/program-rtmp`                                         |
| UDP receiver  | MPEG-TS on UDP port 19003                                                                |
| Program       | 720p59.94 with a one-second GOP, 4.5 Mb/s video and 160 kb/s stereo AAC                  |
| Source rules  | Two seconds to take backup, three-second fault detectors, five seconds to return to main |

1. **Prepare the receivers.** Check availability of the five ports. Provide separate, disposable keys for
   `main_key` and `spare_key`. Enter keys through the block settings, outside URLs and pipeline files.
   For a facility exercise substitute approved destinations, credentials and interfaces. Use a private
   test path. An SRT stream ID and a publish key alone do not encrypt the link.
2. **Press Preview.** Start both external encoders. Select each input to verify motion, framing, language,
   measured levels and track count. Use the same number of audio tracks on both sources. Select the
   encoder to check program format. Wait for **backup ready**. A silent or still standby cannot qualify
   with the backup check enabled. Use an intentional slate only with the appropriate checks disabled.
3. **Start the outputs individually.** After editing a held address, review and apply the change. Check
   that the destination is still held, then press Start. When a different pipeline is open, the Program
   strip and Stop refer to the running one. Check the receiver picture, sound, time, captions and return feed
   after each start. Confirm service and elementary stream IDs on a transport analyser. A UDP sender
   can show **Sending** even with the wrong receiver address. **Ready** on an SRT listener means a
   receiver can connect. Neither indication proves the receiver has decoded the signal.
4. **Exercise failures.** Record the UTC time at sender loss, switch decision, first usable picture and
   first correct audio. Repeat for an abrupt cut, a connected black or frozen feed, silence, an unusable
   standby and both senders down. Bring main back briefly, remove it and verify a fresh return hold.
   Block one destination at its own test receiver and verify the other two independently.
5. **Save evidence.** Open **Activity** and save diagnostics before restarting. The JSON includes output
   numbers, worker statistics, source selection and incident types. It omits names, keys, addresses,
   paths, process IDs and free-form logs. Keep the mapping of output numbers to receiver names locally.
   Record the exact build, hardware, firmware, settings, transport latency and receiver measurements.
6. **Recover safely.** If the selected source is wrong, use the Backup switch's **Source** setting to hold
   a known good feed and apply the change. Check receivers again. A red fallback status calls for a
   source and encoder check. If Coil becomes unreachable, inspect receivers and the independent path
   before restarting. Use the site's bypass if limits are exceeded. Restore automatic mode deliberately.

## Endurance test

On a dedicated host with automatic sleep disabled for the test, run a short pilot first. Use a fresh
local path for each report. The command refuses to overwrite a report. An interrupted run is incomplete.

```powershell
npm.cmd run test:soak -- --seconds 120 --report coil-soak-pilot.ndjson
npm.cmd run report:soak -- --report coil-soak-pilot.ndjson --min-seconds 120
npm.cmd run test:soak -- --seconds 43200 --report coil-soak-12h.ndjson
npm.cmd run report:soak -- --report coil-soak-12h.ndjson
```

The default uses 640 × 360 at 29.97 fps to keep a twelve-hour test affordable. Add `--profile 720p` or
`--profile 1080p` for a heavier 59.94 fps run. Add `--verify-backup` for the two real-time fault detectors.
The run keeps both senders connected. Use the shorter rehearsal separately for actual cuts.

- Each second the test checks counters, processes, source state and drift. The three receiver decoders
  run continuously. The UDP observer also checks packet alignment, transport errors, continuity counters,
  PCR and elementary stream timestamps, including wrap. It uses decoding time when B pictures are present.
- Each decoder starts measuring gaps after two matching half-second tone windows. A run of more
  than 20 ms near silence in the continuous reference tone fails the test, even across windows.
  `peakQuietMs` measures decoded samples. `peakAudioGapMs` measures time between delivered windows.
  These checks apply to the generated tone. Pauses in real program audio may be intentional.
- Every minute it records working set, private memory and handles on Windows, plus log bytes and worker
  statistics. On Linux it samples resident memory and file descriptors. An independent format, tone and
  program check with the same alignment markers runs at the beginning, hourly and at the end.
- For twelve hours, the baseline starts after five minutes. The run fails on growth above 128 MiB or
  64 handles in any measured process, log files above 64 MiB, more than three seconds of clock drift,
  missing media, a receiver sampling gap above three seconds, a UDP clock step above 500 ms, unexpected
  restarts, failed checks or surviving children. The NDJSON records the limits used.
- Require exit code zero and a final `finish` record with `passed: true`. Inspect `violation` records and
  the resource trend. The first violation creates a `fault` record with up to eight recent readings,
  both source clocks, encoder and output progress, free memory and event-loop delay. Per-receiver
  readings include the detected note, last window level in dBFS, age and longest quiet interval. Use these to check
  whether the two senders and the receivers paused together. Retain any failed run and investigate
  before repeating on a quiet machine.

### Read the result

`report:soak` reads the saved NDJSON without starting any media processes. It checks the sequence,
resource samples, worker restarts, receiver measurements and decoded program evidence. The default
minimum is 43,200 seconds. Use a lower minimum only to check an explicitly shorter rehearsal. Keep
the original report and both exit codes with the exact commit tested.

| Status       | Interpretation                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `passed`     | The recorded checks meet the requested duration and limits. Also confirm the original run exited with code zero.       |
| `short`      | The evidence passed for the recorded duration, which was shorter than the requested minimum.                           |
| `incomplete` | There is no finish record. The run may still be active or it may have stopped early.                                   |
| `failed`     | A failure was recorded or a measured value exceeded a limit. Look at the original report for the first fault.          |
| `invalid`    | The report is malformed, inconsistent or missing required evidence. Older runs may lack timing markers or tone checks. |

Only `passed` returns zero. The summary omits arbitrary text from the file. It cannot authenticate
the report, determine the original process exit code or prove how an external receiver behaved.

## Release decision

Record the site's threshold and result for each check before accepting live traffic. This repository's
lab does not certify a hardware decoder, a WAN or a broadcast standard.

| Gate                  | Evidence to retain                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Independent reception | Off-machine SRT, RTMP and UDP receivers, including the actual platform and decoder models, with matched source and receiver recordings                 |
| Timing                | First valid frame and audio after loss and recovery, longest freeze, lip sync, latency, continuity, PCR accuracy and jitter from a separate analyser   |
| Link stress           | Agreed RTT, jitter, burst loss and bandwidth constraints, misconfigured credentials, firewall behavior, repeated disconnects and destination isolation |
| Program fidelity      | Real audio channel layout, language, captions at target cadence, colour range, interlace and aspect ratio through every required path                  |
| Host                  | Full production resolution, simultaneous destinations, GPU and driver, an entire show plus margin, memory trend, disk pressure and power recovery      |
| Rollback              | Rehearsed transfer to independent bypass, previous validated build and configuration, named operator and clear stop criteria                           |
| Distribution          | Reproducible build and dependency inventory, signing, binary and licence review, clean-machine install and removal                                     |

The current switch restarts its reader. An Encoder after it keeps the downstream senders in place and can
supply fallback. Expect a visible transition. A service requiring frame-accurate, hitless switching needs
independent protection and receiver-level proof.
