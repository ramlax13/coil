# Feature backlog

What is not built yet, grouped by area. Nothing here is scheduled; a suggested order comes first. Each entry
says what exists today, so it is clear what would be new. What is built is recorded in
[the design doc, §14](design/0001-runtime-architecture.md#14-implementation-status-2026-11-10), and the state of
the project as a whole in [handoff.md](handoff.md).

When something here is built, take it out of the list and say so in the "Built" line of its section, with the
design section that describes it.

## Suggested order

Suggested on 2026-11-16 by the agent that built the features below. The owner has not agreed an order, so treat
this as advice. The reasoning: make what exists dependable and installable before adding to it.

| #   | Work                                                                                                                                                           | Why here                                                                                                                                                       | Needs from the owner                                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 1   | Fix the known limitations a first user runs into (below)                                                                                                       | They are failures of things the app already offers, not missing features                                                                                       | Nothing                                             |
| 2   | Resource monitoring and an overload warning (below)                                                                                                            | "The encoder cannot keep up" is the most common way a stream goes bad, and today nothing says so. Its memory readings are also what makes item 3 worth running | Nothing                                             |
| 3   | A soak test: a pipeline left running for a day, with memory, restarts, drift and log size recorded                                                             | The product's promise is that a stream stays up, and nothing has run for longer than a few minutes. Design milestone M5                                        | A machine that can be left alone for a day          |
| 4   | Packaging: an installer, a bundled ffmpeg, then signing ([Desktop app](#desktop-app))                                                                          | Until then only someone with Node.js and ffmpeg installed can run it                                                                                           | Three decisions, listed in [handoff.md](handoff.md) |
| 5   | Day-to-day use: a log of restarts, failovers and alarms kept by the engine; keep streaming with the window closed; hearing the preview; native Open and Export | Small pieces that an operator notices within the first hour                                                                                                    | Nothing                                             |
| 6   | Larger features, chosen by audience: scenes, picture-in-picture and audio mixing for streamers; bitrate ladders, SCTE-35, 5.1 and SRT bonding for broadcasters | Each is weeks of work, and which comes first depends on who the product is for                                                                                 | Which audience comes first                          |

## Known limitations to fix

Recorded in [design §14.3](design/0001-runtime-architecture.md#143-known-limitations) when they were found. They
are listed here too because they are the first item above.

- **A source with no sound** gives a stream with no audio track, which does not match the fallback slate. The
  camera and screen inputs add silence for this reason; file, address and ingest inputs do not
- **A file whose audio is ADTS AAC inside MPEG-TS** cannot be published to the hub as it is. A look at the file
  before start, and a fix-up or a clear message, is the remedy
- **An H.265 ingest sent straight to an RTMP output** (no Encoder) loses its picture, because the output does
  not know to ask the hub for H.265
- **A file that is not looping** ends, and a pipeline with an Encoder then shows the slate until it is stopped
- **Drift** between a worker's clock and real time is reported, and nothing acts on it

## Resources

Built: each block shows frame rate, bitrate and speed from ffmpeg's own progress output. Nothing measures the
computer, and nothing warns when an encoder falls behind.

| Feature                  | What it means                                                                                                                                | How it would be done                                                                                                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU and memory per block | What each ffmpeg process, the hub and the app itself are using, on the block and in the inspector, with a short history                      | One long-lived sampler for every process the engine started, not one query per process. On Windows the performance counters; on Linux `/proc`. Measure the sampler's own cost first. A filter block has no process, so its cost is inside its Encoder's |
| GPU per block            | Encode, decode and 3D load and GPU memory for each process                                                                                   | Windows keeps these per process and per engine type (`GPU Engine`, `GPU Process Memory` counters), for any vendor. **Untried on the development machine**: prove it reads sensibly for an NVENC encode before building on it                            |
| A whole-pipeline panel   | Totals, and the blocks ranked by cost, so it is clear which encoder to make cheaper                                                          | From the same samples, in the snapshot                                                                                                                                                                                                                  |
| Overload warning         | A block whose speed stays under 1.00× or that is dropping frames says so, and names the likely fix (faster preset, smaller picture, the GPU) | The numbers are already in the snapshot. Needs a rule with a hold time, like the alarms. Design §14.1 records "encoder can't keep up → Degraded" as tested with a fake process only                                                                     |
| Process priority         | ffmpeg workers above normal priority, so other programs cannot starve a live stream                                                          | `os.setPriority(pid, …)` after spawn; a pipeline setting                                                                                                                                                                                                |
| Thread limit per Encoder | Cap the CPU threads one encoder uses, so several share a machine predictably                                                                 | `-threads` on the Encoder block                                                                                                                                                                                                                         |
| Warnings before start    | More simultaneous NVENC encodes than the driver allows; more software encodes than the CPU has cores for                                     | A preflight check; the NVENC limit depends on the driver version, so it has to be probed, not assumed                                                                                                                                                   |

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

Built: live picture, true-peak meters, loudness and bitrate history for any block (design §14.6), and the
Stream alarm block (design §14.14).

- Hearing the sound of the previewed block
- A larger or pop-out preview, and thumbnails on every block at once
- Waveform and vectorscope views
- More alarms: loudness out of range, audio and video out of sync, a lost source as its own alarm (black,
  frozen and silent are built: design §14.14)
- Alarms sent outside the app (webhook, e-mail), and a record of past alarms
- History kept by the engine rather than the editor, so it survives a reload, and a log of every restart and
  failover

## Resilience

Built 2026-11-12 (design §14.11): the Backup switch, with automatic failover to a backup source and return, and a
manual hold on either source.

- Watching the backup source too, so a switch never moves to a backup that is black or silent (failover on
  a bad main picture or sound is built: design §14.15)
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

Built 2026-11-16 (design §14.17): Preview (start with every output held), starting and stopping one encoder
or output while the rest run, and a name for every block.

- Remembering which outputs are off between runs, so a destination can stay configured and unused
- Stopping and starting an input by itself
- Starting one output from a stopped pipeline in a single click (today: Preview, then its ▶)
- Looking at a picture or sound block at its own point in the chain, not at its encoder's result, and
  looking at an input without running the encoders
- Holding outputs, and starting and stopping blocks, from the command line
- A remote-control API and web dashboard
- Headless server mode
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
- A bundled ffmpeg, so the app does not depend on what is on PATH. Needs a decision on which build: the full
  builds are GPL
- Code signing and auto-update. The icon exists (`apps/desktop/build/icon.ico`, design §14.18); the executable
  shows it once the build is allowed to edit it, which comes with signing
- Keep streaming with the window closed (tray icon), instead of closing the window meaning quit
- IPC instead of loopback HTTP between the window and the engine (design §14.8 says why HTTP was kept)
- Open and Export through native dialogs, and "recent pipelines"
- macOS and Linux builds have not been run
