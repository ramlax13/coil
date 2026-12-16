# Handoff: where Coil stands

Last updated 2026-12-15. Start here if you are picking this project up. This page holds what the other documents
do not: the current state in one place, what has and has not been proven, the decisions that are waiting, and how
work has been done so far. Keep it current: when one of these facts changes, change it here in the same commit.

## In one minute

- Coil is a video streaming toolbox. You arrange blocks into a pipeline; a headless engine keeps it running
  with supervised ffmpeg processes around a local MediaMTX hub. [README.md](../README.md) shows what a user sees.
- This repository starts at the first release. Work dated earlier in these documents is not in its history.
- **Built and tested:** the engine, 32 block types, the visual editor, live preview and alarms, Preview before
  sending and per-block start and stop, and an Electron
  desktop app that runs from source or as an unpacked folder.
- **Not built:** an installer, a bundled ffmpeg, code signing, a long-running (soak) test. Until the
  first two exist, running the app needs Node.js and an ffmpeg on PATH.
- Developed and tested on **Windows 11 only**.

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
2. `ffmpeg` and `ffprobe` on PATH. Development used the gyan.dev **full** build of ffmpeg 8.0. A smaller build
   works for the blocks it supports; anything missing is reported before a pipeline starts.
3. `npm install`, then `npm run fetch-binaries` (downloads MediaMTX v1.21.2 into `.binaries/` and checks its
   SHA-256).
4. `npm run desktop` opens the app. `npm run check` runs the fast checks.

Every command is listed under _Run things_ in [CLAUDE.md](../CLAUDE.md).

## What is verified, and how

| Check                                                        | Command                    | Covers                                                                                                                                                               | State on 2026-11-16                                                                                                                                                                                   |
| ------------------------------------------------------------ | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typecheck, lint, unit tests                                  | `npm run check`            | Schemas, the compiler (the exact ffmpeg command of every block), the diff, the supervisor against fake processes, parsers, editor logic                              | 359 tests in 33 files pass                                                                                                                                                                            |
| Integration and chaos tests                                  | `npm run test:integration` | A real hub and real ffmpeg sending to a stand-in platform, with processes and destinations killed or frozen on the way: 15 files, one per area                       | 69 tests in 15 files pass, in about nine minutes                                                                                                                                                      |
| Desktop app, end to end                                      | `npm run test:desktop`     | The real Electron app driven over the DevTools protocol: sandboxing, keys encrypted on disk, a pipeline started from the window, reload, quit leaving nothing behind | Passes. It needs a display, so CI skips it                                                                                                                                                            |
| CI ([.github/workflows/ci.yml](../.github/workflows/ci.yml)) | on every push              | The first two rows, on Windows and Linux runners                                                                                                                     | First run 2026-12-16: all passed on Linux; on Windows 15 streaming tests failed because Chocolatey's ffmpeg is a launcher. Fixed since (`followLauncher`); check the Actions tab for the run after it |

By hand: the owner ran the desktop app on 2026-11-16 and reported that a camera worked through the _Camera /
capture device_ input, and that the app looked good in general. Which device, and at what size and rate, was not
recorded.

## What has not been verified

Read this list before telling anyone the product is ready.

- **No long run.** Nothing has been left streaming for hours. Memory growth, log growth and drift over a day are
  unknown. The design calls this the soak test (milestone M5).
- **No real platform in the tests.** Outputs are tested against a second MediaMTX standing in for Twitch,
  YouTube and the rest. Whether each real platform accepts the stream has not been tested here.
- **GPU encoding has only been run on an NVIDIA card.** The Intel, AMD and Apple encoders compile to the
  documented commands and are checked before start, but have never encoded a frame in this project.
- **macOS and Linux.** The desktop app has never been built or run on either. Camera and screen capture exist for
  Windows only.
- **Capture hardware.** A capture card, a chosen capture size or frame rate, and a microphone alongside a camera
  have not been confirmed.
- **Native dialogs** in the desktop app (file chooser, the "a pipeline is running" prompt on quit) have not been
  clicked through by a test, and **engine-crash recovery** in the app has never been exercised.
- **Closed captions** were read back with ffmpeg's decoder only, never on a broadcast receiver or a platform.
- The limitations in design §14.3 still stand. The ones a new user is most likely to hit: a source with no
  sound, a file whose audio is ADTS AAC in MPEG-TS, and an H.265 ingest sent straight to an RTMP output.

## Open source

- **The licence is AGPL-3.0-only**, with the copyright held by "The Coil authors" (`LICENSE`, the README,
  `license` in every `package.json`). Coil runs ffmpeg as a separate program, so a GPL ffmpeg does not change
  Coil's licence.
- Of the 501 npm packages installed, 499 carry permissive licences (MIT, ISC, Apache-2.0, BSD and similar) and
  two are under MPL-2.0, which asks only that changes to those two packages' own files be shared. None is GPL,
  and none is unlicensed.
- No third-party binaries, fonts, images or media are stored here. MediaMTX and ffmpeg are downloaded or taken
  from PATH. The only images are Coil's own logo and icons, drawn by `tools/brand.mjs`.
- Vulnerabilities are reported privately: see [SECURITY.md](../SECURITY.md).

Still to do for a downloadable build: a third-party notices file listing the bundled packages' licences, and for
a bundled GPL ffmpeg its licence text and a link to its source. Optional, and usual for a public project: a code
of conduct, and issue and pull-request templates.

## Decisions waiting for the owner

| Decision                  | Why it is waiting                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build a Windows installer | It is configured in `apps/desktop/package.json`, but building one downloads electron-builder's packaging tools, and that download was never approved                                              |
| Which ffmpeg to bundle    | The full builds are GPL, which puts a source-offer duty on anyone distributing the app. An LGPL build lacks libx264 and libx265                                                                   |
| Code signing              | Needs a certificate, which costs money. An unsigned installer shows a SmartScreen warning                                                                                                         |
| The order of the backlog  | [backlog.md](backlog.md) opens with a suggested order. It is a suggestion; nothing is scheduled                                                                                                   |
| Checking the name Coil    | Nobody has searched trademarks, domains or package names for it. A payments company used the name Coil until 2023, outside video                                                                  |
| A contributor agreement   | AGPL keeps the option of selling other licences only while one party owns all the copyright. Before accepting outside code, decide whether contributors sign an agreement that allows relicensing |

## How work is done here

- **Branches.** One commit per finished piece. `main` moves only when the owner says so.
- **Before a commit:** `npm run check`, and `npm run format`. Before a commit that touches the supervisor, the
  hub, the engine or any block's ffmpeg arguments: `npm run test:integration` as well.
- **Every feature updates four documents:** a dated subsection in design §14 (what was built, measured, tested,
  **not tested**, limits), the backlog (remove what was built, add what was left out), the README, and a rule in
  CLAUDE.md if something was learned the hard way.
- **New npm packages** are named in the commit message that adds them. Anything else that has to be downloaded
  or installed is asked for first.
- **Tests never open a camera or a microphone**, and never record the screen beyond a 320-pixel corner that is
  measured and discarded.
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
