# Handoff: where Coil stands

Last updated 2026-12-26. Start here if you are picking this project up. This page holds what the other documents
do not: the current state in one place, what has and has not been proven, the decisions that are waiting, and how
work has been done so far. Keep it current: when one of these facts changes, change it here in the same commit.

## In one minute

- Coil is a video streaming toolbox. You arrange blocks into a pipeline; a headless engine keeps it running
  with supervised ffmpeg processes around a local MediaMTX hub. [README.md](../README.md) shows what a user sees.
- This repository starts at the first release. Work dated earlier in these documents is not in its history.
- **Built and tested:** the engine, 32 block types, the visual editor, live preview and alarms, Preview before
  sending and per-block start and stop, and an Electron
  desktop app that runs from source or as an unpacked folder.
- **Windows contribution** now includes flow-based switching, an optional standby quality check,
  receiver tests, a repeatable soak harness and an operator activity view. The editor requires Apply
  after changes to a held destination. Engine commands from the editor carry a plan ID (design §14.20).
  Use **Load failover demo** on an empty canvas or start with
  [the rehearsal guide](windows-contribution.md).
- **File inputs** use FFprobe for connected recordings before Start and Apply. MPEG-TS with AAC
  travels to the hub over SRT. Video-only recordings require an explicit silent stereo choice.
  A failed header or track check preserves the running program (§14.23).
- **Encoder audio** uses the sample count between confirmed timing changes. The timing tests
  cover buffered arrivals, missing samples and clocks running fast or slow (§14.24). The network and
  endurance tests also measure short holes in the decoded reference tone on each receiver.
  SRT and UDP contributions preserve the media clock. Both sides of the switch use the same reader.
  The rehearsal and long run measure signed audio offsets in decoded media (§14.25).
- **Windows preview** builds with `npm run preview:windows` on a clean x64 checkout after setup.
  It writes two ZIPs and a checksum file to `apps/desktop/release/preview/`. Keep the three files
  together. See the [first-run guide](windows-preview.md) and §14.26.
- **Endurance evidence** has an offline [report check](windows-contribution.md#read-the-result).
  The default is twelve hours. **No twelve-hour run has passed yet.** The owner chose on 2026-12-21 to
  release the alpha first. Keep the original exit code and report with the tested commit (§14.27).
- **Server version:** `Dockerfile` and `compose.yaml` run the engine and browser editor on Linux, reached over
  SSH, and bring the pipeline and keys back after a restart. See [the guide](docker.md) and §14.30.
- An installer and signing remain open. Running from source requires Node.js and FFmpeg 8 or newer.
  The Windows app offers to install a pinned FFmpeg when it finds none it can use (§14.29).
  Run `npm run test:package:windows` to verify the unsigned executable and exercise its window.
- Development and the new receiver measurements used Windows. GitHub Actions also covers Linux.

## Read in this order

| Document                                                                        | What it is for                                                                                                                                                                          |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [README.md](../README.md)                                                       | What the product does, how to run it, every block                                                                                                                                       |
| This page                                                                       | State, proof, open decisions, conventions                                                                                                                                               |
| [CLAUDE.md](../CLAUDE.md)                                                       | The file map and the **rules that are easy to break**. Written for AI agents, and just as useful to a person: every rule comes from a measured failure                                  |
| [docs/design/0001-runtime-architecture.md](design/0001-runtime-architecture.md) | Why it is built this way. §1 to §4 are the design, §13 the experiments behind it, §14 what was built: one dated subsection per feature, each ending in what was tested and what was not |
| [docs/backlog.md](backlog.md)                                                   | What is not built, with a suggested order                                                                                                                                               |
| [CONTRIBUTING.md](../CONTRIBUTING.md)                                           | Setup, checks, how to add a block                                                                                                                                                       |
| [examples/](../examples/)                                                       | Complete pipelines to run                                                                                                                                                               |

## Set up a machine

1. Node.js 22.12 or newer (Electron 45 requires it; development used Node 26).
2. `ffmpeg` and `ffprobe` 8 or newer on PATH. Development used the gyan.dev **full** build of ffmpeg 8.0. A smaller build
   works for the blocks it supports; anything missing is reported before a pipeline starts.
3. `npm ci`, then `npm run fetch-binaries` (downloads MediaMTX v1.21.2 into `.binaries/` and checks its
   SHA-256).
4. `npm run desktop` opens the app. `npm run check` runs the fast checks.

Every command is listed under _Run things_ in [CLAUDE.md](../CLAUDE.md).

## What is verified, and how

| Check                           | Command                                       | Coverage                                                                                                                                          |
| ------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript, lint and unit tests | `npm run check`                               | Includes worker clocks, secret handling, readiness, report privacy, stale commands and switch routes                                              |
| Integration and fault injection | `npm run test:integration`                    | Real FFmpeg and MediaMTX on loopback. Covers source, worker, hub and destination failure. Set `COIL_SKIP_SCREEN=1` to omit screen capture.        |
| Destination recovery            | `npm run test:network`                        | [SRT delay, loss, isolated outage and blocked RTMP recovery](windows-contribution.md#interrupt-one-destination)                                   |
| Live cut                        | `npm run demo:contribution`                   | Real SRT or UDP main, RTMP standby, three independent program decoders, tones and transport timing                                                |
| Endurance                       | `npm run test:soak`                           | Twelve-hour default with a unique NDJSON report. Require a passing final record.                                                                  |
| Desktop                         | `npm run test:desktop`                        | Sandboxing, encrypted keys, exported diagnostics, cancelled Stop, reload, relaunch, guarded Preview edits and HLS delivery in an isolated profile |
| CI                              | [GitHub Actions](../.github/workflows/ci.yml) | Check the run for the exact proposed commit on Windows and Linux. A green CI run does not exercise Electron or the long run.                      |

Windows focused failover, alarm and caption suites passed with FFmpeg 8.0 full and 9.1 essentials,
MediaMTX v1.21.2 and Node.js 26.13.1. See [design §14.19](design/0001-runtime-architecture.md#1419-windows-contribution-and-failover-2026-12-17)
for the loss timings and lab limits.

By hand: the owner ran the desktop app on 2026-11-16 and reported that a camera worked through the _Camera /
capture device_ input, and that the app looked good in general. Which device, and at what size and rate, was not
recorded.

## What has not been verified

Read this list before telling anyone the product is ready.

- **Production load.** The synthetic lab cannot establish endurance of a production host, a hardware
  encoder or the actual destination mix. Keep an independent receiver and a measured fallback plan.
- **No real platform in the tests.** Outputs are tested against a second MediaMTX standing in for Twitch,
  YouTube and the rest. The owner streamed to YouTube over RTMP with a much earlier version. No real
  platform has been retested with the current one.
- **GPU encoding has only been run on an NVIDIA card.** The Intel, AMD and Apple encoders compile to the
  documented commands and are checked before start, but have never encoded a frame in this project.
- **macOS and Linux.** The desktop app has never been built or run on either. Camera and screen capture exist for
  Windows only.
- **Capture hardware.** A capture card, a chosen capture size or frame rate, and a microphone alongside a camera
  have not been confirmed.
- **Native dialogs** in the desktop app (file chooser, the "a pipeline is running" prompt on quit) have not been
  clicked through by a test, and **engine-crash recovery** in the app has never been exercised.
- **Closed captions** were read back with ffmpeg's decoder only, never on a broadcast receiver or a platform.
- Remaining limitations include missing audio on live sources, frame-rate
  reduction with embedded captions and transitions between live sources. A direct HEVC ingest now
  requests enhanced RTMP where supported. Check the destination's codec support.

## Open source

- **Coil uses AGPL-3.0-only.** The preview includes a copy of `LICENSE` and names its corresponding
  source ZIP in `build.json`. The same file lists application dependencies and their lockfile integrity values.
- `THIRD-PARTY-NOTICES.txt` covers the npm bundles and points to the separate Electron, Chromium and
  MediaMTX notices. The preview carries MediaMTX under `resources/binaries`. The operator supplies
  the FFmpeg and FFprobe command-line tools. Check the inventory and native dependency notices for
  the exact build before distribution.
- The repository includes
  Coil's logo, its icons and a Windows screenshot of the synthetic rehearsal. The sample uses no
  recordings or customer material.
- Vulnerabilities are reported privately: see [SECURITY.md](../SECURITY.md).

The [issue template](../.github/ISSUE_TEMPLATE/bug_report.md) asks for a reproducible route, test
environment and independent receiver evidence. A code of conduct and a pull request template remain
optional follow-up work.

## Decisions waiting for the owner

| Decision                  | Why it is waiting                                                                                                                                                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build a Windows installer | It is configured in `apps/desktop/package.json`, but building one downloads electron-builder's packaging tools, and that download was never approved                                                                                    |
| Bundling ffmpeg           | Settled for now: the owner chose an install button on 2026-12-21 (§14.29). Bundling a GPL build would add a duty to offer the matching source                                                                                           |
| Code signing              | SignPath Foundation is free for open source, but asks for an earlier release and some reputation. Azure Artifact Signing costs about $10 a month and shows an individual's legal name. Neither removes the SmartScreen warning at first |
| The order of the backlog  | [backlog.md](backlog.md) opens with a suggested order. It is a suggestion; nothing is scheduled                                                                                                                                         |
| Checking the name Coil    | Nobody has searched trademarks, domains or package names for it. A payments company used the name Coil until 2023, outside video                                                                                                        |
| A contributor agreement   | AGPL keeps the option of selling other licences only while one party owns all the copyright. Before accepting outside code, decide whether contributors sign an agreement that allows relicensing                                       |

## How work is done here

- **Branches.** One commit per finished piece. `main` moves only when the owner says so.
- **Before a commit:** `npm run check`, and `npm run format`. Before a commit that touches the supervisor, the
  hub, the engine or any block's ffmpeg arguments: `npm run test:integration` as well.
- **Every feature updates four documents:** a dated subsection in design §14 (what was built, measured, tested,
  **not tested**, limits), the backlog (remove what was built, add what was left out), the README, and a rule in
  CLAUDE.md if something was learned the hard way.
- **New npm packages** are named in the commit message that adds them. Anything else that has to be downloaded
  or installed is asked for first.
- **Tests never open a camera or a microphone.** The Windows capture suite can sample a 320-pixel
  desktop corner. Set `COIL_SKIP_SCREEN=1` to skip that test. The contribution labs use generated signals.
- **Secrets:** stream keys are never written to a document, a log, a test fixture or a commit.

## Where things are at runtime

Nothing the app writes is inside the repository. A checkout may live under a sync client such as
OneDrive, which locks files while it syncs them.

| What                                                                | Where (Windows)                                |
| ------------------------------------------------------------------- | ---------------------------------------------- |
| Desktop app: engine state, logs, autosaved pipeline, encrypted keys | `%LOCALAPPDATA%\coil\desktop`                  |
| CLI and `npm run app`: pidfile, hub config, slates, logs            | `%LOCALAPPDATA%\coil\engine`                   |
| MediaMTX binary                                                     | `.binaries/` in the repository (not committed) |
| Built app, packaged app                                             | `apps/desktop/out`, `apps/desktop/release`     |

To debug a pipeline, see _Debug a pipeline_ in [CLAUDE.md](../CLAUDE.md). After an interrupted test run, look
for strays with `tasklist | grep -i -E "ffmpeg|mediamtx"`.

## If the next developer is an AI agent

Most of this project was written by Claude Code working from the owner's instructions. `CLAUDE.md` is loaded
automatically and carries the rules. Two more things worth knowing:

- Ask before downloads, installs, anything involving keys, and anything that touches `main`.
- On Windows, a Git Bash heredoc eats backslashes. Write a file that contains them with an editor tool, not a
  heredoc.
