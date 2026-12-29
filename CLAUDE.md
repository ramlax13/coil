# Claude Code Instructions for Coil

Context and guidelines for AI agents working on this project.

## Project overview

Coil is a video streaming toolbox: the user arranges blocks (inputs, picture and sound filters, encoders,
outputs) into a pipeline, and
a headless engine keeps that pipeline running with supervised ffmpeg processes around a local MediaMTX hub.

Milestones M0 to M4 are built; hardening and packaging (M5) are open. Read `docs/handoff.md`
first: it says where the project stands, what has and has not been verified, which decisions are waiting for the
owner, and how work is done here. Read `docs/design/0001-runtime-architecture.md` before making structural
changes: it is the agreed design, §14 records what is built and where the implementation deviates, and §10 lists
milestones.

- **Done:** M0 (spike), M1 (workspace), M2 (supervisor), M3 (hub, compiler, reconciler, blocks, CLI, chaos tests),
  the editor half of M4 (a React Flow editor in `apps/desktop` that drives the engine through the host API), and
  the toolbox block set (32 blocks by now, with filter chains folded into their encoder, design §14.5), and live
  preview and audio metering of any block (design §14.6), and audio track selection, multi-track streams and
  MPEG-TS PID settings (design §14.7).
- **Done too:** the Electron shell (`apps/desktop/electron`, design §14.8): one sandboxed window, the engine in
  a `utilityProcess`, keys encrypted with `safeStorage`, native file choosers, an unpacked packaged build. The
  editor still runs in a plain browser as well (`npm run app`).
- **And since:** closed captions through the Encoder (§14.9), a custom fallback slate (§14.10), and the Backup
  switch, the first block with two inputs (§14.11).
- **And then:** a backup server for RTMP outputs (§14.12), SRT for receivers (§14.13), the Stream alarm
  (§14.14), failover on a bad picture or sound (§14.15), and camera and screen inputs on Windows (§14.16).
- **Latest:** Preview (start with outputs held), starting and stopping one encoder or output, and a name
  for every block (§14.17).
- **And:** the logo, the app icon and the brand guide (§14.18, `docs/brand.md`).
- **Live operation (§14.19)** covers source flow and standby checks, transactional preflight,
  sender health, operator diagnostics and the Windows contribution and endurance labs.
- **Operator actions (§14.20).** Compare the full settings of held blocks. A worker missing from
  the live diff can still send to the old address on Start. Check the reviewed plan ID inside the
  engine queue. Stats, a block ID or a document ID alone cannot identify the reviewed plan.
- **Desktop rehearsal (§14.21).** Offer the guided cut only for the unchanged synthetic graph
  with its single passive alarm. The packaged Windows smoke test also checks metadata, the icon
  and the fetched MediaMTX files before opening the app.
- **Network tests (§14.22).** A paused TCP receiver and a frozen FFmpeg clock are two distinct
  events. Measure both. After a destination outage, prove the receiver gets new media and keep
  decoders on unaffected paths connected throughout the exercise.
- **Recording preflight (§14.23).** Use `reviewPlan` for the editor's commands and diff so they reflect
  the same file headers as the warnings. Only publish new file information after reconciliation.
  Never substitute silence for an explicit missing track or require a source probe to stop a worker.
- **Next:** `docs/backlog.md`, which opens with a suggested order. For the app itself: an installer and code
  signing.
- **When a feature is finished**, write it down in the same commit: a dated subsection in design §14 (built,
  measured, tested, not tested, limits), the backlog, the README, a rule here if one was learned, and
  `docs/handoff.md` if the project's state, an open decision or a convention changed.

## Tech stack

- TypeScript (strict), npm workspaces, Node 22.12+ (Electron 45 and electron-vite 6 require it)
- zod 4 for every schema; types are inferred from schemas
- Vitest for unit and integration tests; ESLint (type-checked) and Prettier
- ffmpeg (from PATH) and MediaMTX v1.21.2 (pinned, fetched into `.binaries/`)
- Packages export TypeScript source directly and run through `tsx`. The only build is the desktop app's:
  electron-vite bundles everything into `apps/desktop/out`, with no runtime `node_modules`

Vite 6 and Vitest 3 are still the versions in use; nothing has required moving to the newer majors yet.

## Architecture

```
PipelineDoc ──compile──► RunPlan ──diff against running──► start / stop / restart only what changed
                                                              │
                              hub (MediaMTX) ◄── source workers, encode workers ──► egress workers
```

| Path                                      | Purpose                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `packages/schema/src/doc.ts`              | PipelineDoc schema, secret references, migrations                                          |
| `packages/schema/src/plan.ts`             | RunPlan, worker and hub-path plans, PlanDiff                                               |
| `packages/schema/src/protocol.ts`         | Engine snapshot and events (what a UI consumes)                                            |
| `packages/blocks/src/`                    | One definition per block: config schema, UI hints, `plan()`                                |
| `packages/blocks/src/graph.ts`            | Builds an encoder's filter graph from the filter blocks in front of it                     |
| `packages/blocks/src/fields.ts`           | Shared field schemas, filter-graph escaping, frame rates, URL logins                       |
| `packages/engine/src/compiler/`           | Pure `compile(doc) → RunPlan`, graph validation                                            |
| `packages/engine/src/reconciler/`         | Pure `diffPlans(current, desired) → PlanDiff`                                              |
| `packages/engine/src/supervisor/`         | `Worker` state machine, progress parser, backoff, orphan reaping                           |
| `packages/engine/src/hub/`                | MediaMTX config generation, API client, `HubManager`, slate rendering                      |
| `packages/engine/src/plan/resolve.ts`     | Fills hub URLs and secrets into argv; redaction                                            |
| `packages/engine/src/monitor/`            | Live preview: one on-demand ffmpeg per watched stream (pictures, loudness)                 |
| `packages/engine/src/monitor/alarms.ts`   | Reads black / frozen / silent alarms from a Stream alarm worker's log                      |
| `packages/schema/src/preview.ts`          | Preview messages and their byte-stream framing, shared by server and UI                    |
| `packages/engine/src/failover.ts`         | Pure timing rule of a Backup switch: when to leave a source, when to return                |
| `packages/engine/src/run.ts`              | Pure rule of which blocks are off (held outputs, stopped blocks) and the plan without them |
| `packages/engine/src/probe.ts`            | Lists a source's tracks with ffprobe, on arguments the input block builds                  |
| `packages/engine/src/ffmpeg-install.ts`   | Downloads, verifies and unpacks the pinned FFmpeg build (Windows x64)                      |
| `packages/engine/src/devices.ts`          | Lists this computer's cameras and audio inputs (DirectShow, Windows only)                  |
| `packages/engine/src/engine.ts`           | `Engine`: apply / plan / preflight / stop / snapshot / probeSource                         |
| `packages/engine/src/cli.ts`              | `coil` command line                                                                        |
| `packages/schema/src/host.ts`             | Host API: every call a UI can make, with its parameter schema                              |
| `packages/engine/src/host/service.ts`     | `HostService`: implements the host API on an Engine, transport-free                        |
| `packages/engine/src/host/server.ts`      | Loopback HTTP transport for the host API, plus static file serving                         |
| `apps/desktop/electron/main.ts`           | Electron main: the window, the engine process, quit handling, file chooser                 |
| `apps/desktop/electron/engine-process.ts` | The engine's utility process: Engine + HostService + loopback host server                  |
| `packages/engine/src/host/vault.ts`       | Keys encrypted at rest through `safeStorage`; never written in the clear                   |
| `apps/desktop/electron/preload.ts`        | The one function the page gets from the shell (`coilShell.pick`)                           |
| `tools/brand.mjs`                         | Draws the logo, icon and favicon; renders the bitmaps (`npm run brand`)                    |
| `tools/desktop-smoke.mjs`                 | End-to-end test of the built or packaged app over the DevTools protocol                    |
| `apps/desktop/src/store.ts`               | Editor state (zustand); mirrors the engine snapshot, never decides run state               |
| `apps/desktop/src/model/`                 | Pure editor logic: doc conversion, connection rules, generated form fields                 |
| `apps/desktop/src/components/`            | Toolbar, palette, canvas, block node, inspector, status bars                               |
| `packages/engine/test/`                   | Integration and chaos tests (`*.itest.ts`) and their harness                               |

## Rules that are easy to break

These come from measured failures (design §13). Do not "simplify" them away.

- **Outputs never read the hub over RTSP.** RTP has no DTS; with B-frames a copied stream gets broken timestamps.
  Egress reads RTMP, or SRT for SRT destinations. Encoders may read RTSP because they decode.
- **"Running" means output time is changing**, not that the process is alive or that progress lines arrive. A
  worker blocked on a dead destination keeps printing progress with a frozen `out_time`.
- **Gate workers on the hub path being `online`**, never `ready`/`available`: an always-available path is ready
  while only its slate is playing.
  The one exception is a stage whose encoder asked for `preRoll` (_Send the fallback before the source
  arrives_): its readers may start on the slate, because showing it is the point.
- **A stage's slate must match the stage's exact output format**, or platforms see a format change mid-stream.
- **Keep both sides of a contribution switch on the same clock** (§14.25). With an SRT or
  UDP input on either side the encoder reads local MPEG-TS over SRT. Other encoders read RTSP
  over TCP with arrival timestamps. Keep the stage publisher on RTSP so its slate can take
  over promptly. Test buffered audio, actual gaps and signed alignment with
  `npm run test:integration -- audio-clock.itest.ts sync.itest.ts` and `npm run demo:contribution`.
- **A filter block has no process and no hub path.** It returns a `filter` step; the compiler hands every
  filter between a hub stream and an encoder to that encoder, which runs them in one ffmpeg. Never give a
  filter its own worker: each extra encode costs quality, CPU and latency.
- **A switch block is a rule, not a process.** It has no worker and no hub path. The compiler records it in
  `RunPlan.switches` and gives each worker that reads through it `backupReads` and `switch`; the command is
  compiled for the main source, and the engine redirects what it reads at spawn time and restarts only those
  readers when the switch changes source. A switch's settings are outside every worker's identity, so editing
  them restarts nothing, but they show in `PlanDiff.switches` so the editor can still offer Apply.
- **Which blocks are off is run state: not document, not plan.** Preview (`outputs: 'hold'`) and a block's
  stop button live in the engine's `RunState` and are forgotten at Stop. The engine keeps the compiler's plan
  whole (`full`) and runs it without the workers of blocks that are off (`current`); starting or stopping a
  block must diff to that block's worker and nothing else, and must not reconfigure the hub. Never write
  "off" into a document, and never let it into a worker's identity.
- **A stopped encoder takes its outputs off with it.** They must not go on sending the fallback slate: the
  slate is for a source that is lost, not for a stream stopped on purpose.
- **A held output's problems are warnings.** An address not filled in or a key not entered must not keep
  the rest from being looked at (`compile(doc, { held })`, `softenOff`). They become errors again the
  moment that output is started.
- **A block's name is no part of what runs.** `label` is outside the worker's `spec`, so renaming restarts
  nothing; a running engine learns new names through `engine.rename`, not through Apply.
- **A worker's command may be chosen at each start, but only among commands the compiler produced**:
  the main or backup source of a switch (`redirect`), the main or backup destination of an output
  (`backupArgv`, picked by `useBackupDestination` from the count of failures in a row).
- **A source counts as there only while its hub path is `online`**, for a switch as for a gate: an
  always-available path with nothing publishing is not a source to stay on.
- **An encoder's output format never varies.** `buildGraph` fits the picture to the encoder's size before the
  first block that draws in output pixels, and again at the end if a later block reshaped it.
- **User text and file paths inside a filter graph go through `filterValue` / `filterPath`.** ffmpeg unescapes a
  graph twice; one level of escaping is an injection bug and a crash on the first comma.
- **Reading H.265 from the hub over RTMP needs `-rtmp_enhanced_codecs hvc1`.** Without it the hub silently drops
  the video track and the output carries sound only.
- **Reading several audio tracks from the hub over RTMP needs `-rtmp_enhanced_codecs mp4a`** (`hvc1,mp4a` with
  H.265). Without it the hub sends the first audio track only, and says so only in its own log.
- **How many audio tracks a hub stream carries is fixed at compile time** (`HubPathPlan.audioTracks`,
  `ctx.upstreamAudioTracks`). The slate, the hub's source fallback and every reader are planned for that number,
  so an input lists its tracks explicitly and never maps "all". With more than one track, maps are strict (no
  `?`): a missing track must stop the worker, not quietly change the stream's shape.
- **Closed captions ride inside the video, and libx265 drops them unless given `-a53cc 1`.** libx264 and the
  NVIDIA encoders keep them by default. ffmpeg's caption reader (`movie=…[out0+subcc]`) loses its place in H.265
  with closed GOPs even when every frame carries captions, so tests read captions through
  `captionLinesOf`, which re-encodes to H.264 first.
- **Outputs that read MPEG-TS from the hub pass `-analyzeduration 1000000`; outputs that read RTMP must not.**
  ffmpeg's default five-second look at MPEG-TS delays every start and then releases a burst. Over RTMP a
  track exists for the reader only once its first packet arrives, so a short look at a stream that has just
  started can miss the picture and send sound only (tried, caught by the integration suite, taken out).
- **An encoder always names its picture (`-map 0:v:0`).** ffmpeg's own choice skips a picture whose size it has
  not read yet, which is any MPEG-TS stream joined between keyframes, and goes on with sound only. Retries
  spaced like the keyframes then miss every time. Named, the picture is waited for (design §14.28).
- **Tests never open a camera or a microphone.** The capture input's command is covered by unit tests, and the
  only device test is of a name that does not exist. The screen test grabs a 320-pixel corner, checks the size
  of the stream that arrives, and keeps nothing. Do not add a test that records from the user's devices.
- **Screen capture uses gdigrab.** ffmpeg's Desktop Duplication grabber (`ddagrab`) costs less CPU but returned
  no pictures at all in the session this was built in, hanging the process.
- **UDP inputs use `fifo_size=0`.** ffmpeg's UDP receive thread delivered nothing on Windows with ffmpeg 8.0.
- **The engine starts the real ffmpeg, never a launcher.** Chocolatey puts a launcher on PATH that runs the real
  program as a child; killing it leaves ffmpeg streaming, and its crash is never noticed. `followLauncher` in
  `packages/engine/src/binaries.ts` finds the program behind it. Any other way of locating a binary needs the same.
- **A GPU encoder is proven before start** (`probeHardwareEncoder`): being compiled into ffmpeg says nothing
  about the GPU or driver. Blocks state what they need of ffmpeg in `needs`; preflight checks it.
- **A preview monitor is not a worker.** It is outside the plan, the diff and the snapshot, exists only while
  someone is watching, and must be gone when the last viewer closes, when the connection drops and when the
  pipeline stops. It reads; it never publishes. Its failure text goes through the redactor like any log line.
- **A Stream alarm is a worker, unlike a preview.** It is in the plan, runs for as long as the pipeline does,
  and is supervised like any output; what makes it special is `watch: true`, which has the engine read
  alarms from its log. Its filters only speak at `-loglevel info`, and blackdetect reports a black stretch
  only when it is over, so its start is taken from the frame metadata it sets (`metadata=mode=print`).
- **When ffmpeg rebuilds a watcher's filter chain, the faults it was tracking are void.** A stream that changes
  format under a watcher (a source leaving or returning, the hub's stand-in taking over) makes ffmpeg log
  "Reconfiguring filter graph"; the new detectors never report the old fault over, so `parseAlarmLine` turns
  that line into a reset. Without it an alarm stays raised for good.
- **Previews are measured by the engine, not decoded in the page.** The UI draws JPEGs and numbers it is sent,
  so what it shows does not depend on which codecs a browser can play.
- **Secrets never appear in a document, a plan, a log line or a snapshot.** Documents hold `{ "$secret": id }`.
  Anything logged goes through `Redactor`; anything displayed uses `displayArgv` or the `redacted` argv.
- **The compiler is pure and platform-independent.** No filesystem, no clock, no randomness, forward slashes in
  paths. Invalid input yields diagnostics, never an exception.
- **The engine only runs argv it compiled itself.** No pass-through of raw ffmpeg arguments from a document.
- **A source probe runs only what the block builds.** `source.probe` takes a block type and its settings, the
  block's `probe()` returns the ffprobe input arguments, and the reply is a parsed track list or a redacted
  error string. A block whose source serves one reader at a time marks its probe `exclusive`, and the engine
  refuses it while the pipeline is reading that source.
- **Coil installs one FFmpeg build, pinned in `packages/engine/src/ffmpeg-install.ts`.** The address, size and
  SHA-256 are constants there; `ffmpeg.install` takes no parameters, and nothing is unpacked before the checksum
  matches. The installed copy goes before PATH and after `COIL_FFMPEG`. To change the build, check the SHA-256 in
  two places and run the integration suite with it.
- **FFmpeg 8 is the oldest accepted** (`MIN_FFMPEG_MAJOR`), because nothing older is tested. Lower it only after a
  full integration run on that version.
- **The host API never returns a secret's value and never accepts a command to run.** A UI can set a key and
  learn which ids have values. `ingest.address` and `listener.address` are the two deliberate exceptions: each
  shows the user their own key, for the one block they ask about, so they can paste it into an encoder or a
  receiver.
- **The host server checks Host, Origin and a bearer token on every API call** and binds 127.0.0.1. Do not relax
  any of the three; `packages/engine/src/host/server.test.ts` says why each exists.
- **The desktop window is an ordinary sandboxed page** (`sandbox`, `contextIsolation`, no Node integration, no
  navigation away from the engine's origin, no new windows). The preload exposes one function, a file chooser
  that returns a path. Do not add anything to it that reads a file, runs a command or returns a key.
- **On a server, keys are saved only under a key file the operator supplies** (`keyed-secrets.ts`). A key that does
  not open the saved ones stops the start: carrying on would erase them at the next change. Never generate the
  key file next to the data it protects.
- **What `serve --resume` brings back is what was applied, with what was off still off** (`running.json`). Never
  resume from the autosaved pipeline, which holds edits nobody applied. Pressing Stop deletes the record, and a
  record that cannot be written or read must lead to nothing on air, never to an older run.
- **The container uses host networking so the editor can stay on loopback.** Do not bind the host server to
  0.0.0.0 to make a published port work.
- **Keys are decrypted in the Electron main process and held in the engine process; the page never has them.**
  `SecretVault` writes ciphertext only, and writes nothing if the OS offers no key store.
- **Quitting the desktop app stops the engine first and waits for it** (`requestQuit` in `main.ts`): every
  ffmpeg and the hub must be gone before the app exits. Closing the window is quitting.
- **The logo and icons are generated.** Change `tools/brand.mjs` and run `npm run brand`; never edit the SVGs
  or bitmaps it writes by hand. Copper is the brand's colour only: it never stands for a state in the interface.
- **The editor refuses on the canvas what the compiler would reject** (`canConnect` in
  `apps/desktop/src/model/doc.ts`). Keep the two in step.
- **Hub listeners stay on loopback** except RTMP/SRT when an ingest block, or an SRT output for receivers,
  asks for LAN exposure. No anonymous hub access, including the control API. A receiver's credential
  (`HubPathPlan.serve`) can read the one path it was made for and nothing else.

## Common tasks

### Add a block type

1. Add a definition with `defineBlock` in `packages/blocks/src/` (config schema with `.meta({ title })` on each
   field, `ui` including a `summary`, and `plan()`), and list it in `blocks` in `packages/blocks/src/index.ts`.
   A picture or sound block has category `filter` and returns `{ filter: { video, audio, … } }`; anything that
   draws in output pixels sets `space: 'frame'` and sizes itself from `ctx.frame`. Give enum fields
   `.meta({ labels })`, mark file and folder fields with `.meta({ format: 'file' | 'directory' })`, and list the
   ffmpeg encoders, filters and protocols the command uses in `needs`.
2. Add compile tests in `packages/engine/src/compiler/compile.test.ts` for the command it produces.
3. Files, folders and `needs` are checked before start with no extra code. Only a new _kind_ of check goes in
   `packages/engine/src/preflight.ts`.
4. Cover it in an integration test: `packages/engine/test/toolbox.itest.ts` runs every filter block in one
   chain and checks the picture that arrives; `protocols.itest.ts` is the place for new protocols.

Nothing else needs to change: validation, the plan, health mapping and (in M4) the config form all derive from
the definition.

### Run things

```bash
npm run check              # typecheck + lint + unit tests (fast, no binaries)
npm run test:integration   # real hub + real ffmpeg (~9 min; needs fetch-binaries and ffmpeg)
npm run demo:contribution  # measure a synthetic main loss and return at all three receivers
npm run test:soak          # 12 hours by default, see docs/windows-contribution.md
npm run engine -- plan examples/file-to-hls.json
npm run engine -- run <pipeline.json> --verbose
npm run format             # prettier
npm run dev                # editor with hot reload at http://localhost:5173, backend on 5174
npm run app                # build the editor, start the engine, open the editor in the browser
npm run desktop            # build the Electron app and open it
npm run test:desktop       # build it, then drive the real app end to end (window, keys, pipeline, quit)
npm run package            # unpacked app in apps/desktop/release (no installer)
npm run preview:windows    # committed x64 build, corresponding source ZIP and checksums
npm run brand              # redraw the logo and icons from tools/brand.mjs
```

Run a single integration file with `npx vitest run --project integration packages/engine/test/<name>.itest.ts`.

### Work on the editor

- A block's form is generated from its zod schema (`apps/desktop/src/model/fields.ts`). To change a field's label,
  help text, range or default, change the schema in `packages/blocks`, not the UI.
- To try a change in a real browser, start `npm run dev` and drive the page. Blocks can be connected by dragging
  between handles. `window.confirm` and `alert` are not used anywhere; keep it that way, they block automation.
- The Electron window loads the built editor from the engine's host server; there is no hot reload inside
  Electron. Develop the UI in the browser with `npm run dev`, then confirm with `npm run test:desktop`.
- The UI must work under the production content security policy (no inline scripts, no remote origins). Check a
  change that adds a dependency with `npm run build` and `npm run engine -- serve`.

### Debug a pipeline

- `npm run engine -- plan <doc>` prints the exact ffmpeg commands (secrets masked).
- `run --verbose` streams every worker's stderr and the hub's log.
- Log files are under the state dir: `%LOCALAPPDATA%\coil\engine\logs` on Windows,
  `~/.local/state/coil/engine/logs` on Linux. `--state-dir` overrides it.
- In integration tests, wrap a failing wait in `explainOnFailure(engine, …)` to dump worker states and log tails.

## Environment notes

- A checkout may live under OneDrive. The engine's state dir is deliberately outside the repo because OneDrive locks
  files it is syncing. Do not move runtime files (pidfile, hub config, slates, logs) into the project folder.
- Git Bash's `tar` cannot read zip files; `tools/fetch-binaries` calls Windows' own `tar.exe` by full path.
- Refused localhost connections take about 2 seconds to fail on Windows. Tests wait on state, not on the clock.
- Windows refuses to replace a file another program holds open, and can refuse an open while one is being replaced.
  ffmpeg rewrites an HLS playlist that way, so a test never reads the live one: use `copyOfHls`.
- The CC1 test signal writes field one. At 60 fps a recording can start with field-two padding. Select
  `-data_field first` when decoding this fixture or ffmpeg can follow the empty field for the entire run.
- A publisher can remain attached for many seconds after its last packet. Use monotonic time and
  counters from fresh hub polls. Test the picture and sound at the receivers during a cut.
- `lavfi.black_start` marks even a single black frame. Keep the black hold in the engine. A standby
  detector also needs advancing video on the current publisher before it can approve a take.
- Keep diagnostics on an allowlist. Never serialize a whole snapshot, URL, log tail or process argument
  list into the operator's shareable report.
- Keep measurement helpers and offline report checks usable without FFmpeg or MediaMTX. Only
  integration tests and live rehearsals should import the binary-checking test harness.
- After an interrupted test run, check for strays: `tasklist | grep -i -E "ffmpeg|mediamtx"`.

## Testing expectations

Every change should keep `npm run check` green. Changes to the supervisor, hub manager, engine or any block's
ffmpeg arguments should also keep `npm run test:integration` green, since those are the parts unit tests fake.
