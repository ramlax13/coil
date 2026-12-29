<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg">
    <img src="docs/brand/logo-light.svg" alt="Coil" height="56">
  </picture>
</h1>

Coil is a visual toolbox for live video. Connect blocks to bring a stream in, change it, and send it out in
the formats you need: convert between protocols, re-encode, sort out the audio, add graphics, and feed several
destinations at once. FFmpeg does the media work, and you never have to write its commands.

![Coil on Windows. One 1080i UDP feed is deinterlaced, then split into a 1080p version with a logo and level sound, and a vertical version with a title. They go to SRT receivers, a recording, a UDP feed and a web stream](docs/one-feed-many-formats.png)

_One 1080i feed with two languages becomes a 1080p version and a vertical H.265 version, sent four ways. The
signal is generated. [Open this pipeline](examples/one-feed-many-formats.json)._

> **Windows alpha, for testing away from air.** Download the x64 ZIP from
> [Releases](https://github.com/ramlax13/coil/releases) and follow the [first-run guide](docs/windows-preview.md).
> The app is unsigned, and long-running stability is not established yet. See the
> [release notes](docs/releases/2.0.0-alpha.0.md) for what has been measured and what has not.

## What you can do with it

- **Convert between protocols.** Take in SRT, RTMP, RTSP, HLS, MPEG-TS over UDP or multicast, files, cameras,
  capture cards or a screen. Send out SRT, RTMP, RTSP or UDP, write HLS, or record. With nothing to change in
  the picture or sound, the stream is repackaged without re-encoding.
- **Change the format.** Set resolution, frame rate, bitrate and H.264 or H.265, on the CPU or a GPU.
  Deinterlace 1080i, convert HDR to SDR, or cut a vertical version from a wide picture.
- **Sort out the audio.** Pick, reorder and label language tracks. Take a stereo pair from a multi-channel feed,
  put a one-sided microphone on both sides, swap left and right, set loudness, or fix lip sync.
- **Add graphics and adjust the picture.** Logos, text, a clock, colour controls and 3D LUTs.
- **Send different versions to different places.** One source can feed several encoders, and each encoder several
  destinations. If one destination stops responding, it reconnects by itself while the others carry on.
- **See and hear every step.** Select a block for a live picture, true-peak meters and loudness. **Preview** runs
  everything with the outputs held, so you can check before anything is sent.
- **Prepare for a lost source.** Show a slate, switch to a backup, or raise an alarm on a black, frozen or silent
  stream. A switch can include a visible pause.

Some routes to start from:

| You have                                     | You need                                       | Blocks                                                             |
| -------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------ |
| A multicast feed on the local network        | The same stream over SRT                       | UDP / multicast in → SRT destination                               |
| OBS sending one stream                       | Twitch, YouTube and a recording                | RTMP ingest → Encoder → two RTMP destinations and Record to folder |
| A 1080i feed with commentary on channels 3–4 | 1080p with that commentary as the stereo sound | Input → Deinterlace → Audio channels → Encoder → output            |
| A wide program                               | A vertical version with a logo                 | Input → Crop → Image overlay → Encoder → output                    |
| A feed with English and Spanish tracks       | One language per platform                      | Input → Encoder → two RTMP destinations, each with its own track   |

Every block is listed under [Blocks](#blocks), and [examples/](examples/) has complete pipelines.

## How it works

```
                        ┌──────────────── local media hub (MediaMTX) ────────────────┐
OBS ── RTMP/SRT ──────► │ src/obs ──► encode worker ──► stage/main ──► egress worker ─┼──► Twitch
file ── source worker ► │ src/file                                 ├─► egress worker ─┼──► YouTube
                        └──────────────────────────────────────────└─► egress worker ─┼──► disk
                                                                                      ┘
```

- Every source publishes into a local hub once. Every consumer reads from the hub. Nothing else talks directly.
- Each ffmpeg process does one job (pull a source, encode, or push one destination) and is supervised on its
  own. A failure restarts that one process and nothing else.
- You edit a document. The engine compiles it to a plan, diffs the plan against what is running, and restarts
  only what changed. It can tell you what an edit will interrupt before you apply it.

## Quick start

**Using the Windows ZIP?** Open **Coil.exe** and press **Install FFmpeg** if it asks. The
[first-run guide](docs/windows-preview.md) covers the rest. The steps below are for building from source.

Use Node.js 22.12 or newer with `ffmpeg` and `ffprobe` 8 or newer from the same build on PATH. On Windows,
`winget install --id Gyan.FFmpeg --exact` installs both, and the editor can also install its own copy. A full build
with libx264, SRT, libx265, drawtext and zscale covers the widest range of blocks. Preflight checks
the selected pipeline and local capabilities. Confirm remote destinations separately.

```bash
npm ci
```

```bash
npm run fetch-binaries
```

`fetch-binaries` downloads the pinned MediaMTX release and verifies its SHA-256 before unpacking it.

### Run it on a server

Coil also runs on a Linux server in Docker, with the same editor in your browser over SSH. It picks up where it
left off after a restart. See [Run Coil on a server](docs/docker.md).

### Open the editor

```bash
npm run desktop
```

This builds the app and opens its window. (`npm run app` does the same without Electron: it starts the engine and
opens the editor in your browser.) Add blocks from the left, connect
them left to right, fill in their settings, and press **Start**, or **Preview** to look first (below). Each
block shows whether it is live, its frame
rate and bitrate, and why it is waiting or retrying if it is not. Select a block while the pipeline runs to
**monitor** it: a live picture of the stream at that point, a true-peak meter for each audio channel, loudness in
LUFS, and a graph of its bitrate over the last few minutes. While the pipeline runs you can keep editing: the
bar under the toolbar says exactly what **Apply changes** will restart and what it will leave alone.

**Look before you send.** **Preview** starts the inputs and encoders and holds every output: nothing is sent or
recorded, and you can select any block to see its picture and sound levels, including what the crop, overlays
and encoder settings will give a destination. A destination that is not filled in yet does not stand in
the way. Start each output with the ▶ on its block when you are ready, or all of them with **Start all
outputs**. If you change a held destination, review **Apply changes** first. The destination stays held
after Apply. Check it again before pressing Start.

**One block at a time.** Each encoder and output has its own ■ and ▶ on the applied canvas. Stopping
one output leaves the others running. Stopping an encoder can take its outputs off air or cause a
switch to backup. Dependent outputs can restart when the encoder starts again. While the canvas has
unapplied changes, the Program strip and global Stop still follow the running pipeline. Apply or undo
the edits before using individual controls. Only the selected, available switch input animates.
Amber and **On backup** identify the standby route.

**Names.** Select a block and type over its title to give it a name of your own ("Twitch", "Studio camera").
Renaming a block keeps its processes running.

**Program and Activity.** The Program strip follows the applied pipeline while you edit. It shows the
selected source, standby readiness, fallback and individual sender states. **Sending** means the sender
is progressing. Check the return feed for delivery. **Activity** shows speeds, drift, dropped frames,
restarts and recent events in UTC. **Save diagnostics** exports numbered measurements and event types
without names, addresses, keys or log text. If the editor loses contact, recheck the receivers before
restarting. Stopping a transmitting pipeline asks for confirmation.

In the desktop app, file and folder settings have a **Browse** button, and the stream keys you enter are kept
across restarts, encrypted with a key your operating system holds (DPAPI on Windows, the keychain on macOS). The
engine runs in a process of its own, so reloading the editor keeps the stream running. Quitting the app
stops it and asks first. In the browser, keys are held in memory until the engine stops. Use the key
fields to keep credentials out of the pipeline file. Credentials embedded directly in addresses are
part of the document.

The editor is served on `127.0.0.1` only and its address carries an access token, so other machines and other
websites cannot reach it.

To build a folder you can copy to another Windows machine (no installer yet):

```bash
npm run package
```

The unsigned app is in `apps/desktop/release/win-unpacked`. Keep the folder together. MediaMTX is
included. If the target machine has no FFmpeg, Coil offers to install it. Use `npm run test:package:windows` to
build and exercise the unpacked executable on a Windows desktop.

From a clean commit, `npm run preview:windows` builds the unsigned x64 ZIP, a source ZIP from the
same commit and `SHA256SUMS.txt` under `apps/desktop/release/preview/`. Use
`npm run preview:windows -- --check` to inspect an in-progress build without making archives.
See the [preview guide](docs/windows-preview.md) for requirements and the first cut.

You can also run a pipeline file without the editor. Copy [examples/file-to-hls.json](examples/file-to-hls.json),
point `path` at a video file and `dir` at an existing folder, and:

```bash
npm run engine -- run examples/file-to-hls.json
```

Press Ctrl+C to stop. Every process the engine started is stopped with it.

### Try losing a source

On an empty canvas choose **Load failover demo** and press **Start**. When both sources are ready, press
**Cut main**. Watch the green route give way to amber and the colour bars change to a moving card.
Press **Restore main** to see the four-second return hold. The [sample](examples/failover-rehearsal.json)
uses two generated signals and a passive alarm. It opens no capture device and sends nothing off the machine.

There is also a measured version for the command line:

```bash
npm run demo:contribution
```

Coil generates two moving test signals, cuts the SRT main feed and brings it back. Three local
receivers measure the switch to the RTMP backup, check the picture and reference tone, and inspect
UDP transport continuity. No accounts or capture devices are needed. Use `-- --profile 360p` on
a smaller machine or `-- --primary udp` to rehearse UDP source loss. For a staffed test, start with
[the example pipeline](examples/windows-contribution.json) and the [operator guide](docs/windows-contribution.md).

## The engine CLI

```
npm run engine -- run <pipeline.json>         Start the pipeline and keep it running
npm run engine -- plan <pipeline.json>        Show the ffmpeg commands it would run, starting nothing
npm run engine -- preflight <pipeline.json>   Check the pipeline and this machine, starting nothing
npm run engine -- blocks                      List the block types
npm run engine -- serve [--open]              Run the editor's backend and serve the built editor
```

`serve` takes `--resume` to bring back what was running after a crash or a reboot, and `--vault-key <file>` to
keep stream keys across restarts, encrypted. The [server version](docs/docker.md) uses both.

Useful `run` options:

| Option             | What it does                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------- |
| `--secrets <file>` | JSON file of secret values, e.g. `{ "twitch_key": "live_…" }`                                |
| `--watch`          | Keep the active run through a partial save or invalid edit and apply the next valid document |
| `--verbose`        | Print worker log lines (always redacted)                                                     |
| `--json`           | Emit engine events as JSON lines                                                             |
| `--duration <sec>` | Stop after this long                                                                         |

Keep stream keys outside the pipeline file. A block refers to a secret by id (`{ "$secret": "twitch_key" }`) and
the value comes from the secrets file or from an environment variable named `COIL_SECRET_<id>`. Secrets and
internal credentials are masked in everything the engine logs or prints.

## Blocks

**Inputs** bring a stream in.

| Type                | What it does                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `input.rtmpListen`  | Receive a stream from OBS or another encoder over RTMP, with a stream key                |
| `input.srtListen`   | Receive a stream from an encoder that calls in over SRT, with a stream key               |
| `input.file`        | Play a video file as if it were live, optionally looping                                 |
| `input.url`         | Pull from an IP camera (RTSP), an RTMP server, or an HLS / HTTP address                  |
| `input.srtCaller`   | Call an SRT listener and pull its stream                                                 |
| `input.udp`         | Receive MPEG-TS over UDP, unicast or multicast                                           |
| `input.capture`     | A webcam, capture card or virtual camera on this computer, with an audio input (Windows) |
| `input.screen`      | This computer's screen, an area of it, or one window (Windows)                           |
| `input.testPattern` | Colour bars or a test card with a 1 kHz tone, on one audio track or several              |

**Switching** chooses between sources.

| Type              | What it does                                                                             |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `switch.failover` | Backup switch: pass the main source on, and move to a backup by itself when main is lost |

**Picture and sound** blocks change what is in the stream. Chain as many as you like in front of an encoder: the
whole chain runs inside that encoder's process, so the stream is decoded once and encoded once.

| Type                   | What it does                                                               |
| ---------------------- | -------------------------------------------------------------------------- |
| `filter.crop`          | Cut the picture to another shape, such as vertical 9:16                    |
| `filter.rotate`        | Rotate by 90° or 180°, mirror or flip                                      |
| `filter.deinterlace`   | Turn 1080i / 576i / 480i into whole frames, at frame or field rate         |
| `filter.image`         | Overlay a logo, watermark or full-frame graphic                            |
| `filter.text`          | Draw a line of text                                                        |
| `filter.clock`         | Burn in the time of day                                                    |
| `filter.color`         | Brightness, contrast, saturation, gamma                                    |
| `filter.colorSpace`    | Convert BT.601, full-range or HDR (HDR10, HLG) video to BT.709 SDR         |
| `filter.lut`           | Apply a 3D LUT (`.cube` and others)                                        |
| `filter.audioLevel`    | Gain or mute                                                               |
| `filter.loudness`      | Hold the sound at a loudness target (−14, −16, −23 or −24 LUFS)            |
| `filter.audioDelay`    | Delay the sound for lip sync                                               |
| `filter.audioChannels` | Mono mix, one side to both, swap, or pick a pair from a multi-channel feed |

**The encoder** turns pictures and sound back into a stream.

| Type             | What it does                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `process.encode` | Convert resolution, frame rate (including 23.976 / 29.97 / 59.94), codec (H.264 or H.265) and bitrate, on the CPU or a GPU (NVIDIA, Intel, AMD, Apple) |

**Outputs** copy a stream somewhere. They never re-encode.

| Type               | What it does                                                           |
| ------------------ | ---------------------------------------------------------------------- |
| `output.rtmp`      | Send to Twitch, YouTube, Kick or any RTMP(S) server                    |
| `output.srt`       | Call an SRT listener and send it the stream                            |
| `output.srtListen` | Let receivers call in over SRT and take the stream, any number at once |
| `output.rtsp`      | Publish to an RTSP server                                              |
| `output.udp`       | Send MPEG-TS over UDP to an address or a multicast group               |
| `output.hls`       | Write a live HLS playlist and segments to a folder                     |
| `output.record`    | Save the stream to disk as MKV, fragmented MP4 or TS                   |
| `output.alarm`     | Watch a stream: alarm on a black or frozen picture, or no sound        |

How they combine:

- **Protocol conversion** needs no processing at all: connect an input straight to an output (SRT in, RTMP out)
  and the stream is repackaged, not re-encoded. It costs almost no CPU, but the output disconnects when its source
  does; the engine warns you about that.
- **Anything that changes the picture or sound** needs an Encoder after it, because only an encoder can turn the
  result back into a stream. The editor will not let you connect a picture or sound block straight to an output.
- **An output connected to an encoder** keeps streaming a "be right back" slate when the source drops or the
  encoder restarts. The Encoder's _Fallback text_ and _Fallback picture_ settings change what that slate shows:
  your own line, or an image such as a "starting soon" card. With _Send the fallback before the source arrives_
  turned on, outputs go live as soon as the pipeline starts and show that card until the source connects.
- **A Stream alarm** connects to any stream the way an output does, and watches it instead of sending it. It
  raises an alarm when the picture has been black or still, or the sound silent, for longer than you set, and
  clears it when the fault is over. The block turns amber and says what is wrong; the app shows a notice.
- **SRT for receivers** turns the direction round: decoders and players call in to this computer and are sent
  the stream. It needs no process of its own, any number can connect with the one access key, and the block shows
  the address to give them while the pipeline runs.
- **An RTMP destination can have a backup server.** If the main server cannot be reached twice in a row the
  output sends to the backup instead, with the same stream key, and says so on its block. The YouTube preset
  fills in YouTube's backup address. (To send to both servers at once, which YouTube also supports, use two
  outputs.)
- **Several versions of one source** (1080p for one platform, vertical for another) are several encoders fed from
  the same input, each with its own chain. Any block can feed any number of others, and each branch is its own
  process: changing one does not restart the rest.

### Backup sources

A **Backup switch** takes two sources, _main_ and _backup_ (inputs or encoders), and passes one of them on.

- It moves to the backup when the main source has been gone for the time you set (3 seconds by default), and back
  when main has returned and stayed for a while (10 seconds), so one hiccup or a reconnecting encoder does not
  make the stream jump back and forth. The block shows which source is on air and what it is waiting for.
- Put an Encoder after it. A switch restarts the Encoder to read the other source. Its fallback can
  cover the change while the senders keep their connections. Receivers can still see a gap. An
  output connected directly to the switch reconnects when the selected source changes.
- Its _Source_ setting can also hold it on main or on backup. That can be changed while the pipeline runs, which
  makes it a manual switch between two sources.
- With _Also switch on a bad picture or sound_ turned on, it treats the main source as lost while its picture is
  black or frozen or its sound is silent, even though the sender is still connected. That costs one extra decode
  of the main source.
- _Check the backup before switching_ requires a full observation window of moving video and sound
  before an automatic take. It uses one more decode. Leave it off for a deliberate still or silent
  standby. A manual hold overrides automatic selection.
- Both sources must carry the same number of audio tracks. Confirm audio layouts, captions, cadence
  and picture format through the encoder and on fallback.

### Audio tracks

A source with several audio tracks (languages, commentary, a clean feed) can have one picked out or several
carried through.

- **At an input**, _Audio tracks_ says which tracks to bring in and in what order. A number picks by position and
  a language code by label: `2` takes the second track, `spa` the Spanish one, `eng, spa` carries two, `2, 1`
  swaps the first two. An ingest block has _Audio tracks sent_ instead, since the sender decides.
  **Detect tracks**, under the field, asks the file, address or stream what it holds and lists its tracks with
  their language, codec and channels; click a track to bring it in or leave it out.
- **For a File input**, Coil checks the recording with FFprobe before applying it. A missing track or
  an ambiguous language blocks the change. Use the track number for a language shared by two tracks.
  For an intentionally video-only clip, leave **Audio tracks** at `1` and turn on **Supply silent
  stereo for video-only files**. Coil warns about the silence and supplies a 48 kHz stereo track.
  A backup checked for sound will still fail a silence check.
- **MPEG-TS recordings** use a local SRT connection to carry their original picture and audio into the
  hub. The container is detected from the file contents, so renaming a file is unnecessary.
- **An Encoder** encodes every track it is given, each with the same settings and the same sound blocks.
- **At an output**, MPEG-TS (SRT, UDP), RTSP and recordings can send `all` tracks or a list such as `2, 1`, and
  label them with languages (`eng, spa`). RTMP and HLS outputs take one track; _Audio track_ says which. So one
  encoder can feed an English stream to one platform and a Spanish one to another.
- **SRT and UDP outputs** can also set the identifiers a broadcast receiver goes by: service name, provider and
  ID, and the PMT, video and audio PIDs.

**Closed captions** embedded in the video (CEA-608/708) pass through outputs and through the Encoder, in H.264 and
H.265, and _Detect tracks_ says when a source has them. An Encoder set to a lower frame rate than its source drops
part of the caption data, so keep the rate or raise it. Subtitle tracks (DVB, teletext) are not carried.

A pipeline is planned for an exact number of tracks, so a list is always explicit: there is no "all" at an input.
If a source turns out not to have a track that was asked for, that input fails and says so.

See [examples/](examples/) for complete pipelines.

What is not built yet is listed in [docs/backlog.md](docs/backlog.md), with a suggested order.

## Repository layout

```
packages/schema/     zod schemas: pipeline document, run plan, engine protocol
packages/blocks/     block definitions: config schema, UI hints, and what each block runs
packages/engine/     compiler, reconciler, supervisor, hub manager, host API, CLI
apps/desktop/        the visual editor (React + React Flow) and the Electron shell around it
tools/fetch-binaries pinned MediaMTX download with checksum verification
tools/desktop-smoke  end-to-end test of the built desktop app
tools/brand.mjs      draws the logo and icons (npm run brand)
docs/handoff.md      where the project stands: start here when picking it up
docs/docker.md       running Coil on a Linux server
docs/brand.md        the name, logo, colours and voice
docs/design/         architecture, milestones, and what was built (one dated section per feature)
docs/backlog.md      what is not built
examples/            complete pipelines
spikes/m0-hub/       the experiments the architecture was validated with
```

## Development

```bash
npm run check
```

runs the typecheck, lint and unit tests without media binaries.

```bash
npm run dev
```

starts the editor with hot reload at http://localhost:5173, with the engine's backend alongside it.

```bash
npm run test:integration
```

runs the integration and chaos suite: a real hub and real ffmpeg processes streaming to a stand-in platform,
with encoders, outputs, the hub and destinations killed or frozen along the way. It needs `ffmpeg` and the
fetched MediaMTX. Set `COIL_SKIP_SCREEN=1` to omit the Windows screen-capture test.

```bash
npm run test:network
```

exercises [destination isolation](docs/windows-contribution.md#interrupt-one-destination) with a
blocked RTMP receiver, dropped and delayed SRT datagrams and a complete SRT outage. It uses generated
signals and local sockets. The same tests run in the integration suite.

```bash
npm run test:soak -- --seconds 43200 --report coil-soak-12h.ndjson
```

runs the [three-output endurance test](docs/windows-contribution.md#endurance-test) with continuous
receiver decoding, MPEG-TS timing checks and per-process resource samples. Both the rehearsal and
the endurance test compare picture and sound timestamps on each path. Encoders fed by SRT or UDP
use the media clock on both sides of the switch. The endurance test also looks for
dropouts longer than 20 ms in the continuous test tone, even when the pitch is still recognisable.

Check the saved evidence with `npm run report:soak -- --report coil-soak-12h.ndjson`.
Require a zero exit from both commands. The [result guide](docs/windows-contribution.md#read-the-result)
explains how to distinguish a short pilot from an interrupted or failed run.

```bash
npm run test:desktop
```

builds the desktop app and checks its real window with synthetic signals. It tests the selected
path, monitor pixels, stereo meters, encrypted keys, saved diagnostics, a held destination edit,
reload and shutdown. It needs a display.

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to add a block, and [docs/handoff.md](docs/handoff.md) for the
state of the project and how work on it is done.

## Name and logo

The logo, the icon and how to use them are in [docs/brand.md](docs/brand.md).

## License

Copyright (C) 2026 The Coil authors.

Coil is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public
License, version 3 only (`AGPL-3.0-only`), as published by the Free Software Foundation. It is distributed in the
hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

In short: you may use, change and share Coil. If you share a changed version, or let other people use a changed
version over a network (as a hosted service, for example), you must make its source available to them under the
same licence.

Coil runs FFmpeg and MediaMTX as separate programs. The Windows preview includes MediaMTX and
its MIT licence in `resources/binaries`. A source checkout obtains it with `npm run fetch-binaries`.
FFmpeg is not included: Coil uses the one on PATH, or downloads a pinned build from its own publisher when you
press **Install FFmpeg**. See `build.json` in the Windows ZIP for
the commit, component inventory and matching source archive.
