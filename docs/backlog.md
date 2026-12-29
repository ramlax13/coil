# Feature backlog

What is not built yet, grouped by area. Nothing here is scheduled; a suggested order comes first. Each entry
says what exists today, so it is clear what would be new. What is built is recorded in
[the design doc, §14](design/0001-runtime-architecture.md#14-implementation-status-2026-11-10), and the state of
the project as a whole in [handoff.md](handoff.md).

When something here is built, take it out of the list and say so in the "Built" line of its section, with the
design section that describes it.

## Suggested order

The current launch priority is Windows contribution and failover over SRT, RTMP and UDP.
The local transport lab, held destination checks and controls tied to the applied pipeline are built
(design §14.19 and §14.20). The editor also has a local cut-and-return rehearsal and the unpacked
Windows app has a package check (§14.21). Local destination tests cover SRT delay, burst loss
and outage plus a blocked RTMP receiver (§14.22). A Windows x64 preview build produces the
unsigned app, its source, third-party notices and checksums (§14.26). Saved endurance reports have
a duration and evidence check (§14.27). The following checks remain.

| Priority | Work                                                                                                        | Evidence needed                                                                            |
| -------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1        | Run the [facility rehearsal](windows-contribution.md) through independent real receivers and impaired links | Per-route switch timing, a return feed, lip sync, caption and transport measurements       |
| 2        | Qualify incoming source formats and fallback                                                                | Missing live audio, changes of cadence, damaged files and repeated reconnects              |
| 3        | Extend the twelve-hour harness to a full-day production load and ten outputs                                | Memory, handles, drift, log and resource trends under real destination load                |
| 4        | Package and sign a Windows candidate                                                                        | Owner decisions in [handoff.md](handoff.md), SBOM and a clean-machine install and rollback |
| 5        | Add operator resource views and external alarms                                                             | CPU and GPU cost per worker, sustained drop alerts and a tested notification path          |

## Known limitations to fix

Recorded in [design §14.3](design/0001-runtime-architecture.md#143-known-limitations) when they were found. They
are listed here too because they are the first item above.

- **Live sources without audio** may disagree with the fallback layout. Camera and screen inputs add
  silence when no audio device is selected. File inputs now check the header and require explicit
  consent to supply silence. They handle AAC in MPEG-TS through a local SRT hop (§14.23).
  Live ingest, UDP and pulled sources still need a matching stream from the sender.
- **Enhanced RTMP interoperability** needs verification on platform receivers. Direct HEVC delivery
  through the local enhanced RTMP receiver works with compatible FFmpeg builds (design §14.19)
- **A file that is not looping** ends, and a pipeline with an Encoder then shows the slate until it is stopped
- **Clock drift** is reported per worker. The encoder corrects sustained audio timing changes
  (§14.24). Generated markers measure picture and sound alignment in each steady state (§14.25).
  Validate transitions and long-term alignment with independent receivers through each cut.
  No automatic restart is triggered by drift alone.

## Resources

Built in design §14.19. Workers report loss of progress and sustained speed below 0.95×, and the
operator sees drift, drops and restart counts. The endurance lab measures private memory on Windows,
resident memory and handles. The desktop still needs live resource views.

| Feature                  | What it means                                                                                                           | How it would be done                                                                                                                                                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU and memory per block | What each ffmpeg process, the hub and the app itself are using, on the block and in the inspector, with a short history | One long-lived sampler for every process the engine started, not one query per process. On Windows the performance counters; on Linux `/proc`. Measure the sampler's own cost first. A filter block has no process, so its cost is inside its Encoder's |
| GPU per block            | Encode, decode and 3D load and GPU memory for each process                                                              | Windows keeps these per process and per engine type (`GPU Engine`, `GPU Process Memory` counters), for any vendor. **Untried on the development machine**: prove it reads sensibly for an NVENC encode before building on it                            |
| A whole-pipeline panel   | Totals, and the blocks ranked by cost, so it is clear which encoder to make cheaper                                     | From the same samples, in the snapshot                                                                                                                                                                                                                  |
| Frame-drop warning       | Alert on a sustained drop rate at normal processing speed                                                               | Measure changes over time and exclude initial synchronisation                                                                                                                                                                                           |
| Process priority         | ffmpeg workers above normal priority, so other programs cannot starve a live stream                                     | `os.setPriority(pid, …)` after spawn; a pipeline setting                                                                                                                                                                                                |
| Thread limit per Encoder | Cap the CPU threads one encoder uses, so several share a machine predictably                                            | `-threads` on the Encoder block                                                                                                                                                                                                                         |
| Warnings before start    | More simultaneous NVENC encodes than the driver allows; more software encodes than the CPU has cores for                | A preflight check; the NVENC limit depends on the driver version, so it has to be probed, not assumed                                                                                                                                                   |

Deliberately left out: a hard cap on CPU. A live encoder that is denied CPU cannot slow down; it drops frames.

## Tracks, PIDs and captions

Built 2026-11-11 (design §14.7): choosing one audio track or several at an input, by position or by language;
carrying up to eight tracks through encoders, slates and outputs; choosing, reordering and labelling tracks at an
output; service name, service ID and PMT / video / audio PIDs on SRT and UDP outputs; and track detection, which
lists what a file, address or stream holds so tracks can be picked by clicking. Embedded closed captions
(CEA-608/708) were tested on 2026-11-12 (design §14.9): they pass through outputs and through the Encoder in
H.264 and H.265, and the track list says when a source has them.

Not built:

| Feature                                           | What it means                                                                                                                   | How it would be done                                                                                                                                                                                                                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-track sound processing                        | Different gain, loudness target or channel layout per track; dropping a track inside an encoder                                 | Sound blocks would need a track setting, and the encoder per-track `-filter:a:N`. Today every track gets the same chain                                                                                                                                   |
| Meters for every track                            | The preview shows levels for the first audio track only                                                                         | One `ebur128` per track in the monitor, and a track switch in the panel                                                                                                                                                                                   |
| Multi-track RTMP and HLS outputs                  | Several audio tracks to a platform over enhanced RTMP; HLS with alternate audio renditions                                      | `-f flv` with several tracks is accepted by ffmpeg 8.0; platform support needs checking one by one. HLS needs `-var_stream_map` and a master playlist                                                                                                     |
| Track detection for ingests, and a check at start | An RTMP or SRT ingest shows what the sender is sending once it connects; Start warns when a source no longer has a chosen track | Probe the hub path of a connected ingest (languages are lost there, the count is not). A probe in preflight for file and URL inputs; it costs a connection per source at every start                                                                      |
| Input-side PID and program selection              | Pick streams of an MPEG-TS input by PID, or one program out of a multi-program transport stream                                 | `-map 0:i:0x101`, `-map 0:p:<program>`. The probe already reports each track's PID; programs are not listed yet                                                                                                                                           |
| Captions through a frame-rate reduction           | An Encoder set to a lower frame rate than its source loses part of the caption data (30 to 25 drops characters from every line) | Caption bytes sit on the pictures that are dropped. Needs the bytes re-timed onto the surviving pictures; ffmpeg's `ccrepack` did not do it in the two arrangements tried. Also unverified: whether receivers accept captions after a frame-rate doubling |
| Closed captions: other forms                      | DVB subtitles and teletext in MPEG-TS, caption tracks in RTMP (`onCaptionInfo`), WebVTT in HLS                                  | Currently dropped: only video and audio are mapped. Needs subtitle tracks through the hub (MediaMTX support varies by protocol) or a side channel around it                                                                                               |
| Captions: burn-in and extraction                  | Draw captions or a subtitle file into the picture; write captions out as a sidecar file                                         | Burn-in is a filter block (`subtitles=` for files; embedded 608 needs extraction first). Extraction is an output                                                                                                                                          |

## Monitoring

Built. Live picture, true-peak meters, loudness and bitrate history (design §14.6), Stream alarm
(§14.14), and the applied program strip, recent incident history and numbered diagnostic export (§14.19).

- Hearing the sound of the previewed block
- A larger or pop-out preview, and thumbnails on every block at once
- Waveform and vectorscope views
- More alarms: loudness out of range, audio and video out of sync, a lost source as its own alarm (black,
  frozen and silent are built: design §14.14)
- Forward selected alerts to an operator-approved destination
- Browse previous sessions and search the rotating event log from the editor

## Resilience

Built. Automatic and manual Backup switch (§14.11), main-source fault detection (§14.15), stalled
publisher detection, backup qualification, confirmed hub changes and a per-state-directory engine
lock (§14.19).

- Reduce the visible transition during a take and qualify receiver buffering under loss and jitter
- Detect loss of only one elementary stream when the remaining track still carries bytes
- More than two sources on a switch, and a priority order among them
- A backup destination for SRT outputs (RTMP outputs have one: design §14.12)
- SRT bonding or RIST for bad links
- Scheduled start and stop
- A video clip as the fallback slate (your own text or picture, and sending it before the source first
  connects, are built: design §14.10)

## Production

- Several live inputs in one picture: scene switching, picture-in-picture, side by side
- Audio mixing across inputs
- Lower thirds and tickers driven by a file or URL
- Animated overlays, scoreboards and countdown timers

## Delivery

- Adaptive bitrate ladders with a master HLS/DASH playlist
- More pull-style outputs served by the hub: RTSP, low-latency HLS, WebRTC/WHEP (SRT for receivers is built:
  design §14.13), a list of who is connected, and an SRT passphrase
- Upload of HLS or recordings to S3-style storage
- Platform presets that check a stream against each platform's limits

## Broadcast

- SCTE-35 ad marker pass-through and insertion
- Timecode burn-in and pass-through
- 5.1 and audio-only outputs
- Broadcast delay with a dump button
- NDI and SDI (DeckLink) inputs and outputs
- 10-bit and HDR output; AV1 and Opus
- Capture on Linux and macOS, a list of monitors to pick from, the computer's own sound without a loopback
  device, and the cheaper Desktop Duplication grabber (camera and screen inputs are built for Windows:
  design §14.16)

## Operations

Built. Preview with outputs held, per-block controls and block names (§14.17), applied output status,
activity and diagnostics, an active-stop prompt and the Windows contribution example (§14.19).

- Remembering which outputs are off between runs, so a destination can stay configured and unused
- Stopping and starting an input by itself
- Starting one output from a stopped pipeline in a single click (today: Preview, then its ▶)
- Looking at a picture or sound block at its own point in the chain, not at its encoder's result, and
  looking at an input without running the encoders
- Holding outputs, and starting and stopping blocks, from the command line
- A remote-control API and web dashboard
- For the server version (`docs/docker.md`, design §14.30): a login and HTTPS so SSH is not needed, a published
  image, GPU encoding in the container, and trying again by itself when a pipeline is refused at start
- Pipeline templates
- Instant replay and clip export from a rolling buffer

## Editor

Asked for by the owner on 2026-11-16, after trying to connect a Text overlay straight to an RTMP destination.

| Feature                         | What it means                                                                                                                                                                     | How it would be done                                                                                                                                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Say why a connection is refused | Today the canvas silently refuses a connection the compiler would reject. The user should be told why, and what to do instead ("put an Encoder between them")                     | `canConnect` in `apps/desktop/src/model/doc.ts` returns yes or no. Have it return the reason, in the compiler's own words, and show it beside the pointer or as a notice when a connection is dropped and refused                                                                              |
| Show what can connect to what   | While a connection is being dragged, the blocks it may be dropped on are marked and the rest are dimmed; and a block says, before any dragging, what it accepts and what it feeds | React Flow reports the start of a connection (`onConnectStart`): run `canConnect` against every block and style them. A line in each block's inspector and in the palette tooltip ("Takes: an input or an encoder. Feeds: an encoder"), derived from the block's category, not written by hand |

## Desktop app

Built 2026-11-11 (design §14.8): the Electron shell, with the engine in its own process, keys encrypted at rest,
native file choosers and an unpacked packaged build.

- An installer (NSIS on Windows, DMG on macOS, AppImage on Linux). The configuration is in
  `apps/desktop/package.json`; building one downloads electron-builder's packaging tools, and an unsigned
  installer triggers a SmartScreen warning
- FFmpeg inside the download, for computers without internet access. **Install FFmpeg** (design §14.29) covers
  the rest. Whoever distributes a GPL build must offer the matching source of FFmpeg and its libraries
- Install FFmpeg on macOS and Linux, and a way to cancel it or remove the installed copy from the app
- Code signing and auto-update. The icon exists (`apps/desktop/build/icon.ico`, design §14.18); the executable
  shows it once the build is allowed to edit it, which comes with signing
- Keep streaming with the window closed (tray icon), instead of closing the window meaning quit
- IPC instead of loopback HTTP between the window and the engine (design §14.8 says why HTTP was kept)
- Open and Export through native dialogs, and "recent pipelines"
- macOS and Linux builds have not been run
