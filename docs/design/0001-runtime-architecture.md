# 0001 — Runtime & Ingest/Relay Architecture

| | |
|---|---|
| **Status** | Accepted — M0 gate passed (§13); M1–M4 implemented and on `main` (§14); M5 open |
| **Date** | 2026-10-15 |
| **Scope** | The foundation Coil is rebuilt on: how a visual pipeline becomes running processes, how those processes are supervised, and how media moves between them |

---

## 1. Summary

**Rebuild, don't refactor.** The current MVP is ~3k lines with no tests, a failing typecheck, and a core design — "one ffmpeg command per input→output path, with the tee muxer for fan-out" — that is wrong for live broadcasting. Every core module (`PipelineCompiler`, `FFmpegManager`, `HLSServer`) would be replaced by this design anyway, so fixing their bugs first is wasted work.

The new architecture has three ideas:

1. **A local media hub.** A bundled [MediaMTX](https://github.com/bluenviron/mediamtx) instance sits at the center. Every source publishes into it once; every consumer reads from it. Nothing talks to anything else directly.
2. **Small, single-purpose, supervised workers.** Each ffmpeg process does exactly one job: *pull a source in*, *encode a stage*, or *push one destination out*. A failure is contained to that worker and is restarted on its own.
3. **Declarative reconciliation.** The UI edits a document; a pure compiler turns it into a **RunPlan** (desired processes + hub paths); a reconciler diffs desired against actual and starts/stops/restarts only what changed. Live edits restart the minimum, and the UI can show exactly what an edit will interrupt *before* it is applied.

The engine is a headless Node/TypeScript package with no Electron dependency. The desktop app is one client of it.

## 2. Why the current approach can't be carried forward

Findings from the review, all reproduced against ffmpeg 8.0 on this machine unless marked:

| Problem | Consequence | Root cause |
|---|---|---|
| A live input (RTMP/SRT listener) feeding two different processing chains compiles to **two ffmpeg processes both binding the same port** | Second chain can never receive the stream | Topology: input is re-opened per path |
| Tee muxer output with Windows paths fails: `Error opening output files: Invalid argument` | "Multiple outputs, same transcoder" is broken on Windows | tee's escaping eats `\` path separators |
| One destination failing in a tee group takes down the encode for all of them; no process is ever restarted | Twitch hiccup ends the YouTube stream too; any blip ends the show | No isolation, no supervision |
| Processing cycle in the graph → `RangeError: Maximum call stack size exceeded` in the **main process** | App crash from a user edit | No graph validation |
| HLS preview server: `GET /../file` returns files outside the served dir, and it listens on all interfaces (reachable from LAN IP) | Any device on the network can read files from the user's disk | `join(dir, req.url)`, no bind address |
| Stream keys printed in full to logs; UI loads unpinned scripts from `cdn.tailwindcss.com` with `sandbox: false` | Key leakage; CDN compromise = control of ffmpeg; UI unstyled offline | Security posture |
| GOP assumes 30 fps when "source" fps is chosen; bitrate is uncapped VBR; scale ignores aspect | 60 fps sources get 1 s keyframes (platforms want 2 s), bitrate spikes | Encoder defaults not designed for live |
| `typecheck` fails (19 errors), `lint` has no ESLint installed, zero tests; Electron 39 is out of support (current: 44) | No safety net for any change | Foundations |
| UI models a whole pipeline as one `isRunning` boolean set from whichever process last emitted | One process exiting marks the whole pipeline stopped | State model |
| Adding a block type requires edits in 4 files, types are redeclared in 4 places | Every feature adds drift | Structure |

**Worth keeping:** the product concept, the React Flow canvas look (`BlockNode` styling), and the field lists in `BlockConfigPanel` as reference material for the new block schemas. Everything else is rewritten.

## 3. Goals and non-goals

**Goals (Phase 1)**

- A pipeline keeps streaming through: a destination dropping, a source dropping, any single process crashing, and the UI crashing or reloading.
- Encode once per distinct processing chain, fan out to N destinations, each destination isolated.
- Editing a running pipeline restarts only affected workers, and says which ones before applying.
- Every block shows its own health (state, bitrate, fps, dropped frames, uptime, restart count).
- Secure by default: nothing listens beyond localhost unless an ingest block asks for it, with auth; secrets never touch disk unencrypted or logs.
- The engine runs headless (CLI) so it is testable end-to-end without Electron.

**Non-goals (Phase 1)** — designed *for*, not built: hardware encoders, overlays/filters beyond scale/fps/format, audio mixing, scene switching, plugins, cloud/headless-server deployment, auto-update.

## 4. Architecture

```mermaid
flowchart LR
  subgraph Desktop["Desktop app (Electron)"]
    UI["Renderer<br/>React + React Flow<br/>(sandboxed)"]
    Main["Main process<br/>(thin: windows, dialogs,<br/>secrets, engine host)"]
  end

  subgraph Engine["Engine (utilityProcess, headless Node)"]
    Comp["Compiler<br/>Doc → RunPlan"]
    Rec["Reconciler"]
    Sup["Supervisor<br/>(workers + hub)"]
    Tel["Telemetry<br/>(stats, logs, alerts)"]
  end

  subgraph Hub["MediaMTX hub (127.0.0.1)"]
    P1["src/obs"]
    P2["src/file1"]
    S1["stage/1080p"]
    S2["stage/720p"]
  end

  OBS(["OBS / encoder<br/>RTMP / SRT"]) -- "publish (auth)" --> P1
  SW["source worker<br/>ffmpeg: file → hub"] --> P2
  P1 --> E1["encode worker<br/>1080p60 · 6 Mbps"] --> S1
  P1 --> E2["encode worker<br/>720p30 · 3 Mbps"] --> S2
  S1 --> X1["egress worker<br/>copy → Twitch"]
  S1 --> X2["egress worker<br/>copy → YouTube"]
  S2 --> X3["egress worker<br/>copy → SRT partner"]
  S1 --> R1["recorder<br/>(hub-native)"]

  UI <-->|typed IPC| Main <-->|MessagePort protocol| Engine
  Sup -. spawns/monitors .-> SW & E1 & E2 & X1 & X2 & X3
  Sup -. spawns/monitors .-> Hub
```

### 4.1 Components

| Component | Responsibility | Notes |
|---|---|---|
| **Hub** (MediaMTX) | Accepts external ingest (RTMP/SRT/WHIP); relays every internal stream; provides `alwaysAvailable` fallback, native recording, preview endpoints, and a control API with per-path stats | Pinned version (currently v1.21.x), MIT, bundled per platform with checksum. Config generated by the engine. Internal listeners on `127.0.0.1`, random free ports |
| **Source worker** | Pull-type inputs (file, SRT caller, RTMP/HLS/URL pull, later capture devices) → publish into `src/<nodeId>` | Listener-type inputs (OBS pushing to us) need no worker — they publish to the hub directly |
| **Encode worker** | One per *stage* (a maximal chain of processing blocks): read upstream hub path → decode → filters → encode → publish `stage/<stageId>` | The only CPU-heavy process. Output parameters are **fixed and normalized** (resolution, fps, GOP, pix_fmt), so downstream never sees a format change |
| **Egress worker** | One per destination: read hub path **over RTMP** (SRT for SRT destinations) → `-c copy` → RTMP(S)/SRT/HLS-to-disk | Cheap. Restarting one never touches another. Must not read over RTSP: RTP carries no DTS, so with B-frames the copied timestamps break (M0 §13.3) |
| **Supervisor** | Spawns, monitors, restarts, and stops all of the above + the hub | §5 |
| **Compiler** | Pure function: `PipelineDoc → RunPlan \| Diagnostics[]` | Deterministic → snapshot-testable |
| **Reconciler** | `diff(desired RunPlan, actual)` → ordered start/stop/restart actions | Worker identity = hash of its spec; unchanged hash ⇒ untouched |
| **Telemetry** | Merges ffmpeg `-progress` stats + hub API path stats into per-node health; per-worker log ring buffers + rotating files (redacted) | Batched to UI at 1 Hz |

### 4.2 Why a hub instead of one big ffmpeg (or our own relay)

| Option | Isolation | Live edits | Source-loss fallback | Effort / risk |
|---|---|---|---|---|
| **A. One ffmpeg per input** (`filter_complex split` + tee `onfail=ignore`) | ✗ one crash kills all; failed tee outputs never come back | ✗ any change restarts everything | ✗ ffmpeg can't swap inputs | Low effort, structurally unreliable |
| **B. Own relay** (ffmpeg → UDP/pipes → ffmpeg) | ✓ | ✓ | ✗ must build switching ourselves | UDP loss under load, no backpressure, lots of bespoke code |
| **C. MediaMTX hub** *(recommended)* | ✓ | ✓ | ✓ `alwaysAvailable` keeps readers connected and plays an offline segment until the source returns | One extra bundled binary; a hop of latency (expected tens of ms on loopback; platforms add seconds anyway) |
| **D. GStreamer in-process** | partial | ✓ dynamic pads | ✓ `fallbacksrc` | Strongest media model, but heavy Windows packaging, weak Node bindings, much steeper for a small team |

C gives us isolation, live editing, and source-loss continuity mostly by configuration, and keeps ffmpeg — which you already know — as the media workhorse. D remains the escape hatch if we outgrow process-level composition.

### 4.3 Hub configuration rules

- Paths are only the ones the RunPlan declares (`src/<nodeId>`, `stage/<stageId>`); no catch-all path, so unknown publishes are rejected.
- Internal RTSP/API/metrics/HLS listeners bind `127.0.0.1`. External ingest listeners (RTMP 1935, SRT, WHIP) are enabled **only** when the doc contains a listener input, bound to the interface the user picks, with publish credentials (generated stream key per input, stored as a secret).
- Read permission for internal paths: localhost only.
- `src/*` paths of live inputs get `alwaysAvailable: true` when "Keep outputs alive on source loss" is on (default on). The built-in offline segment is fine there, because the encode stage normalizes whatever it receives.
- `stage/*` paths also get `alwaysAvailable: true`, but with an `alwaysAvailableFile` slate **the engine renders at that stage's exact output format** (resolution, fps, codecs, sample rate). Otherwise an encoder restart shows the platform a resolution change mid-stream (seen in M0 with the built-in 1080p slate on a 720p stage).
- Pure restream pipelines (no encode stage) can't guarantee a format-matched slate, because the source format is unknown up front. In the UI, source-loss continuity is labeled as requiring an encode stage.
- Internal transport by consumer: **encoders read RTSP/TCP** (they decode, so missing DTS doesn't matter); **egress reads RTMP**, or SRT for SRT destinations, because those carry DTS and preserve it on `-c copy`. Publishers into the hub use RTSP/TCP. AV1 over ffmpeg's RTSP muxer needs `-strict experimental`; SRT/MPEG-TS drops AV1.
- Every internal client authenticates with an engine-generated credential that is valid only from `127.0.0.1`/`::1`. Each external ingest input gets its own credential, which can publish only to its own `src/<id>` path. Anonymous users get the API from localhost and nothing else. (All validated in M0.)

## 5. Supervisor

### 5.1 Worker lifecycle

```mermaid
stateDiagram-v2
  [*] --> Waiting: upstream path not ready
  [*] --> Starting
  Waiting --> Starting: upstream ready (hub API)
  Starting --> Running: first progress with advancing out_time
  Starting --> Backoff: exit / start timeout (15s)
  Running --> Degraded: speed < 0.95 for 30s, or drops rising
  Degraded --> Running: recovered
  Running --> Backoff: exit, or stall (no out_time progress 10s → kill)
  Degraded --> Backoff: exit / stall
  Backoff --> Waiting: delay elapsed
  Backoff --> Failed: restart budget exhausted (if policy is finite)
  Running --> Stopping: plan removed / user stop
  Degraded --> Stopping
  Stopping --> [*]: exited ('q' → 5s → kill)
```

- **"Running" is evidence-based**: it requires `out_time` advancing in `-progress` output. The current code marks a process running after a 500 ms timer. The watchdog must test that **`out_time` advances, not that progress events arrive**. In M0, an egress blocked on a stalled destination kept emitting progress events every 0.5 s for 20 s while `out_time` stayed frozen.
- Egress also gets `-rw_timeout 5000000` as a backstop. In M0 it made a blocked egress exit after ~16 s, not 5 s, so the 10 s watchdog remains the primary mechanism.
- Encoders normally read RTSP with `-use_wallclock_as_timestamps 1`. Without it, each switch between live and slate in the original RTMP test made the fps/resample filters emit ~0.8 s of extra media in a burst. Arrival timestamps kept drift per switch at ≤ 0.36 s in that test. Direct SRT and UDP contributions and their standbys instead use the common MPEG-TS clock (§14.25).
- **Backoff**: exponential with jitter, 1 s → 30 s cap; resets after 60 s of healthy running. Egress default: retry forever (a broadcaster wants their destination back no matter what). File sources: per loop setting.
- **Restart scope**: a worker restarts alone. If an encode worker restarts, its egress workers are *not* restarted: they're reading from the hub, which keeps them connected (with `alwaysAvailable` on stage paths too — to be verified in the spike).
- **Progress parsing** is line-buffered (chunks can split lines) and parses `key=value` on the first `=` only.
- **Hub supervision**: the hub is a worker too. If it dies, every worker loses its connection and goes through backoff; when the hub is back, everything reconverges with no special casing.
- **Readiness** is gated on the hub API (`paths/list` polled at 1 Hz, one call for all paths), rather than letting ffmpeg fail-and-retry against missing paths. Gate on **`online`** (a real publisher is attached), never `ready`/`available`: an `alwaysAvailable` path reports ready even while only the slate is playing.
- **Drift telemetry**: each egress reports media time minus wall time since it started. This is a health signal. M0 left ~0.5 s of residual drift per *encoder* restart (§13.2). If drift ever exceeds a threshold (start at 3 s), restarting the egress resets it at the cost of a platform reconnect. Whether to do that automatically is decided in M3.

### 5.2 Shutdown and orphans

- `before-quit`: prevent default → `engine.shutdown()` (send `q` to every worker, 5 s grace, then kill; hub last) → `app.exit()`. The current code calls `app.quit()` immediately after scheduling the kill timers, so the force-kill fallback never runs.
- **Orphan reaping**: the engine writes a pidfile (pid + process start time + binary path) for every child. On startup it kills any recorded process that is still alive *and* matches start time and path, so a recycled PID is never killed.
- While any pipeline is live: `powerSaveBlocker.start('prevent-app-suspension')`.

### 5.3 Failure matrix (acceptance criteria)

| Event | Expected behavior | Target |
|---|---|---|
| Destination drops (network, platform ingest restart) | That egress worker → Backoff → reconnects; all other outputs unaffected | First retry ≤ 2 s; 0 impact on others |
| Source drops (OBS disconnects) | Hub plays slate; encoders and egress stay connected; destinations see slate, not an ended stream | Live resumes ≤ 3 s after source returns |
| Encode worker crashes | Restarted alone; egress stays connected via hub | Back ≤ 3 s |
| Encode worker stalls | Detected and killed, then restarted | Detect ≤ 10 s |
| Encoder can't keep up (CPU) | Node shows **Degraded** with speed/drops; no restart loop | Visible ≤ 30 s |
| Hub crashes | Hub restarted; all workers reconverge; OBS reconnects on its own | Full recovery ≤ 10 s |
| Renderer crashes / reloads | Stream unaffected; UI rehydrates from engine snapshot | 0 impact |
| App quit | All children gone | ≤ 6 s |
| App/OS crash | Orphans reaped on next launch | Next launch |
| ffmpeg missing, too old, or lacking `libx264`/`srt` | Preflight blocks Start with a specific message | Before start |
| Port in use / dir not writable / disk full | Preflight blocks (port, dir) or node error with cause (disk) | Before start / immediate |

These become the automated chaos-test suite (§9).

## 6. Data model

### 6.1 PipelineDoc (persisted)

```ts
// packages/schema — zod is the single source of truth for types + validation
PipelineDoc = {
  schemaVersion: 1,
  id: string,                    // nanoid
  name: string,
  nodes: { id, type, position, config }[],   // config validated by the block's schema
  edges: { id, source, sourceHandle, target, targetHandle }[],
  settings: { keepAliveOnSourceLoss: boolean, ... }
}
```

- Secrets (stream keys, SRT passphrases, ingest credentials) are **references** (`{ $secret: "sec_ab12" }`) resolved by the main process via Electron `safeStorage` at apply time. A saved/exported pipeline never contains a key.
- Versioned with explicit migrations from day one.

### 6.2 Block definitions (one place per block)

Each block type is defined once:

```ts
defineBlock({
  type: 'output.rtmp',
  category: 'output',
  ports: { in: [{ id: 'av', kind: 'av' }] },
  config: z.object({ server: rtmpUrl, streamKey: secretRef, ... }),  // drives form + validation
  ui: { label, icon, fieldHints, presets: [twitch, youtube, kick] },
  plan: (node, ctx) => ctx.egress({ reads: ctx.upstream(node), args: [...] })  // engine side
})
```

The config form is generated from the schema (with optional custom widgets), so adding a block means adding one definition plus its tests.

### 6.3 RunPlan (computed, never persisted)

```ts
RunPlan = {
  hubPaths: { name, alwaysAvailable?, ingest?: { protocol, auth } }[],
  workers: {
    id, specHash, kind: 'source' | 'encode' | 'egress',
    nodeIds: string[],             // which canvas blocks this worker represents (for health mapping)
    reads?: hubPath, writes: hubPath | destination,
    argv: string[], redactedArgv: string[],
    restart: { policy: 'always' | 'never' | { max: number } }
  }[],
  diagnostics: { nodeId?, field?, severity, code, message }[]
}
```

**Compiler rules:** the graph must be a DAG (cycles are a diagnostic, never a crash) and connections must be typed (enforced in the UI via `isValidConnection` and again in the compiler). Processing blocks between branch points collapse into one stage, and every stage writes a hub path. A branch after a stage is free because it fans out from the hub. An output with no processing upstream gets an egress worker that reads `src/*` directly (pure restream, no encode).

**Live encode defaults** (normalized, so slate↔live switching and restarts are seamless downstream): explicit resolution with aspect-preserving scale+pad, explicit fps, `-g = 2×fps` with `-sc_threshold 0`, CBR-style rate control (`-b:v = -maxrate`, `-bufsize = 2×`), `yuv420p`, 48 kHz audio. "Same as source" stays available for advanced use, but it is not the default.

## 7. Engine ↔ app protocol

Transport-agnostic messages (MessagePort to `utilityProcess` now; WebSocket for headless later), all zod-validated on both sides:

- **Commands**: `preflight(doc)`, `plan(doc) → { plan, diff }` (dry run, which powers "this will restart: Twitch output"), `apply(doc, secrets)`, `stop()`, `restartWorker(id)`, `getSnapshot()`.
- **Events**: `snapshot` (full state + monotonic revision, on subscribe), `workerState`, `stats` (batched 1 Hz), `log` (rate-limited, redacted), `alert`.

The renderer store **mirrors** the engine snapshot and never decides run state itself. Reload = re-subscribe = correct UI.

## 8. Desktop shell & security baseline

- Latest supported Electron (44.x), `sandbox: true`, `contextIsolation: true`, strict CSP with no remote origins; Tailwind compiled at build time (the CDN script goes away); `hls.js` bundled locally.
- Main process is thin: windows, native dialogs, `safeStorage`, hosting the engine. The IPC surface is a small, typed, zod-validated set. The renderer can never pass raw ffmpeg args or arbitrary URLs: the engine only runs argv it compiled itself from a validated doc.
- Destination URL scheme allowlist per block (`rtmp`, `rtmps`, `srt`; disk outputs only to directories chosen via the native dialog).
- Preview: in-app player reading the hub's localhost HLS (or WebRTC/WHEP where the codecs allow; browsers can't play AAC over WebRTC). The standalone `HLSServer` is deleted.
- Logs: per-worker rotating files under `userData/logs`, with secrets redacted at the argv level before anything is logged. "Copy diagnostics" button exports a redacted bundle.

## 9. Repo layout, tooling, testing

```
apps/desktop/          Electron main, preload, renderer (React 19, React Flow, Zustand)
packages/schema/       zod schemas: PipelineDoc, block configs, RunPlan, protocol
packages/blocks/       block definitions (schema + UI hints + plan())
packages/engine/       compiler, reconciler, supervisor, hub manager, telemetry, CLI
tools/fetch-binaries/  pinned MediaMTX (+ ffmpeg, if bundled) with SHA-256 checks
docs/design/
```

npm workspaces, TypeScript strict, ESLint (flat config) + typescript-eslint, Prettier, Vitest. CI on GitHub Actions: Windows + Linux, with macOS added once the platform decision is made.

| Layer | What | How |
|---|---|---|
| Unit | Compiler (doc → RunPlan snapshots), reconciler diffs, supervisor state machine and backoff (fake clock), progress parser (split-chunk fixtures), redaction | Vitest, no binaries |
| Integration | Real hub + real ffmpeg with `lavfi` test sources; a local sink (second hub path or ffmpeg listener) verified with `ffprobe` | Vitest, binaries fetched in CI |
| Chaos | Each row of §5.3, automated: kill worker/hub, stop sink, stop publisher, assert recovery within target | Integration harness |
| Soak | 12 h run, 3 outputs; memory and handle growth bounds, zero unexplained restarts | Manual/nightly, not per-PR |
| E2E | Build pipeline in UI → start → per-node health turns green | Playwright for Electron (M4+) |

## 10. Milestones

| # | Milestone | Exit criteria |
|---|---|---|
| **M0** | **Spike: hub topology** ✅ *done 2026-10-15, gate passed* | See §13. Scripts in `spikes/m0-hub/` (seed for the M3 integration and chaos suites) |
| M1 | Repo reset & foundations ✅ *done 2026-11-10, except the Electron shell, moved to M4* | Workspace + tooling + CI green; Electron shell with security baseline; schema package; old `src/` removed (history stays in git) |
| M2 | Engine core ✅ *done 2026-11-10* | Supervisor + progress/stall/backoff + shutdown/orphan reaping + CLI `coil run doc.json`; unit suite |
| M3 | Hub + compiler + reconciler ✅ *done 2026-11-10; see §14 for what the chaos suite covers* | Blocks: file / RTMP-listen / SRT-listen / SRT-caller in; encoder stage; RTMP(S) / SRT / HLS-to-disk / record out. Integration + chaos suites pass §5.3 |
| M4 | Desktop integration ✅ *editor done 2026-11-10 (§14.4), Electron shell 2026-11-11 (§14.8); the host API travels over loopback HTTP rather than IPC* | Engine in `utilityProcess`; per-node health; preview; logs panel; plan-diff "Apply changes"; save/load/autosave; secrets via `safeStorage`; platform presets (Twitch/YouTube/Kick) |
| M5 | Hardening & packaging 🟡 *preflight, diagnostics, a three-output endurance harness and an unpacked build exist. Installer, FFmpeg distribution and signing are open* | Preflight, diagnostics bundle, soak test pass, signed installer with bundled binaries |

## 11. Decisions (agreed 2026-10-15)

1. **Rebuild in place** in this repo: keep git history, remove the old `src/` in M1.
2. **Bundle MediaMTX**, pinned per platform with checksum verification.
3. **Bundle a pinned ffmpeg build**, with a user override path. The GPL source-offer obligation for distributed builds is tracked for M5 packaging.
4. **Engine dies with the app** in Phase 1. The protocol (§7) keeps a detached service mode possible later.
5. **Windows first**, with Linux in CI from M1; macOS later.
6. **Source-loss slate on by default.**

## 12. Risks

| Risk | Mitigation |
|---|---|
| ~~`alwaysAvailable` switch-over glitches the encoder~~ | **Retired by M0**: no worker exited, the platform never disconnected, max video gap 95 ms |
| Wall-clock input timestamps on encoders could reorder frames when the source uses B-frames (OBS default). M0's source used B-frames and showed no errors or DTS problems, but frame order wasn't checked visually | M3: frame-counter source plus a frame-order assertion in the integration suite |
| ~0.5 s of latency added at the platform per encoder restart | Drift telemetry + threshold (§5.1); investigate hub GOP/backlog behavior on reconnect in M3 |
| Worker credentials appear in ffmpeg argv, which other processes on the same machine can read | Accepted for Phase 1 (same-machine trust boundary; the hub only accepts these credentials from localhost). Rotated each engine start. Never logged (argv redaction) |
| External ingest makes Windows Firewall prompt for `mediamtx.exe` | Installer adds a scoped firewall rule; the UI explains the prompt |
| MediaMTX behavior changes between versions | Pin the version; integration suite runs on every bump |
| Extra hop adds latency | Measured in M0; irrelevant for platform delivery (seconds), and the relevant number for return feeds |
| Process-per-destination overhead with many outputs | Egress is `-c copy` (low CPU/RAM); measure at 10 outputs in soak |
| Windows process-tree edge cases | No worker spawns children; pidfile reaping; chaos tests run on Windows CI |

## 13. M0 spike results (2026-10-15)

Environment: Windows 11, ffmpeg 8.0 (gyan.dev full build), MediaMTX v1.21.2 (`mediamtx_v1.21.2_windows_amd64.zip`, SHA-256 `a84224f5…0e93e467`, verified against the release's `checksums.sha256`; 27.3 MB zipped, 57 MB unpacked). Scripts: `spikes/m0-hub/` (run with `MEDIAMTX=<path to mediamtx.exe>`). **Gate (b) passed. No change to the §4.2 decision.**

### 13.1 (a) Transport matrix: publish → hub → RTSP/TCP read-back

| Publish | Video | Audio | Result |
|---|---|---|---|
| RTSP | H.264 / HEVC | AAC | ✅ |
| RTSP | H.264 | Opus | ✅ |
| RTSP | AV1 | Opus | ✅ only with `-strict experimental` (ffmpeg's RTP AV1 packetizer) |
| RTMP (OBS-style) | H.264 / HEVC (enhanced RTMP) | AAC | ✅ |
| SRT / MPEG-TS | H.264 / HEVC | AAC / Opus | ✅ |
| SRT / MPEG-TS | AV1 | Opus | ❌ video track dropped |

### 13.2 (b) Source loss → slate → live: the gate

Full topology: OBS-sim → RTMP → `src/live` (alwaysAvailable) → encode worker (normalized 720p30 CBR) → `stage/main` (alwaysAvailable) → egress → RTMP → "platform" recording the result. Timeline: 15 s live 720p30 → OBS hard-killed for 15 s → OBS returns at **1080p60** → 15 s → encode worker hard-killed for 5 s → restarted → 15 s.

| | Built-in slate on stage, egress reads RTSP | Format-matched slate on stage, egress reads RTMP, encoder wall-clock input *(final design)* |
|---|---|---|
| Platform connection | never dropped | never dropped |
| Egress / encoder unexpected exits | 0 | 0 |
| Resolution at platform | 720p ↔ **1080p** flips during encoder restart and at startup | constant 1280×720 |
| Duplicate/backward DTS at platform | 249 video, 133 audio packets | **0** |
| Max video PTS gap | 133 ms | 96 ms |
| Media-vs-wall drift at end | +2.3 s | +0.85 s (≤ 0.36 s from source switches; ~0.5 s from the encoder restart) |

The OBS return at a different resolution and frame rate was absorbed by the encode stage's normalization with no visible effect downstream.

### 13.3 Root cause of the DTS damage

Isolated with a 20 s undisturbed run per variant:

| Encoder B-frames | Egress reads via | Result |
|---|---|---|
| 2 | RTSP | egress `out_time` stuck at 0 (timestamps unusable; would also blind the stall watchdog) |
| 0 | RTSP | clean |
| 2 | SRT | clean |
| 2 | RTMP | clean |

RTP doesn't carry DTS. A decoder doesn't care, but `-c copy` does. OBS sends B-frames by default, so passthrough egress must never read RTSP.

### 13.4 (c) Egress failure behavior

| Event | ffmpeg egress | MediaMTX `forward` |
|---|---|---|
| Destination process dies | exits in **70 ms** | retries every 5 s |
| Destination TCP stalls (no RST) | does **not** exit; progress events continue, but `out_time` freezes within ~1.1 s. With `-rw_timeout 5s`, exits after ~16 s | not tested |
| Destination back after 3 s down | reconnected **0.8 s** later (1 s backoff) | reconnected 2.1 s later |
| Visible in hub API | yes (reader entry) | **no** (logs only) |

Decision: ffmpeg egress stays the default because of per-destination stats, control and stall detection. `forward` stays an option for a future low-overhead mode. Test fixture lesson: ffmpeg's `-listen 1` RTMP server can't talk to MediaMTX's RTMP client ("invalid command payload"), so integration tests use a second MediaMTX as the stand-in platform.

### 13.5 (d) Latency (flip-detection, encode + transport + decode, median of 3–4 samples)

| Path | Median |
|---|---|
| Direct ffmpeg → ffmpeg (MPEG-TS/TCP, no hub) | 66 ms |
| Hub, RTSP in → RTSP out | 35 ms |
| Hub, RTMP in → RTSP out | 35 ms |
| Hub, two hops (extra copy relay) | 63 ms (+~30 ms per hop) |

Hub latency is negligible.

### 13.6 (e) Binding and auth (probed from the machine's LAN IP and from localhost)

| Check | Result |
|---|---|
| Internal RTSP and API ports from LAN | not reachable |
| External RTMP ingest port from LAN | reachable (intended) |
| Publish `src/live` from LAN: no creds / wrong key / correct ingest key | rejected / rejected / **accepted** |
| Ingest key publishing to `stage/x` | rejected |
| Engine credential used from the LAN IP | rejected |
| Localhost publish without creds | rejected |
| Publish to an undeclared path (valid creds) | rejected |
| Read `stage/x` from LAN (no creds, or ingest key) | denied |
| Read `stage/x` from localhost: no creds / engine creds | denied / **allowed** |
| Passwords appearing in the hub's log | 0 |

### 13.7 Design changes made from these results

Already applied above: egress reads RTMP/SRT, not RTSP (§4.1, §4.3); format-matched stage slates (§4.3); readiness gated on `online` (§5.1); stall rule is `out_time` advancement plus `-rw_timeout` backstop (§5.1); encoder input uses wall-clock timestamps (§5.1); drift telemetry (§5.1); new risks (§12).

## 14. Implementation status (2026-11-10)

M1 to M4 are implemented: the workspace, the three packages, the pinned-binary fetcher, a headless engine with a CLI, the editor and the Electron shell. The earlier prototype was removed as planned; its history is not part of this repository.

**How to read this section.** §14.1 to §14.3 were written when the engine was finished (2026-11-10) and have been amended since. Every later subsection is one feature, carries the date it was built, and ends with what was tested, what was not, and its limits. For the state of the whole project on one page, and the list of everything unverified, see [docs/handoff.md](../handoff.md).

### 14.1 Failure matrix (§5.3) as tested

Automated in `packages/engine/test/*.itest.ts`, against real MediaMTX v1.21.2 and ffmpeg 8.0 on Windows 11. Times are from single local runs, not statistics.

| Event | Result | Measured |
|---|---|---|
| Destination drops | That egress retries with backoff; the other destination, the encoder and the source keep their processes and show 0 restarts | Reconnected within one backoff interval of the destination returning |
| Destination stalls (TCP black hole) | Watchdog kills the egress on frozen `out_time`; exit reason `stalled`; other output untouched | Killed ~11.5 s after the freeze (10 s timeout plus socket buffers filling) |
| Source drops (RTMP ingest) | Encoder and egress keep running on the slate for 13 s+ with 0 restarts; platform keeps receiving at the stage format | Source return at a different resolution and frame rate absorbed; platform format unchanged |
| Encode worker crashes | Restarts alone; both egress workers keep their pids and 0 restarts; platform never goes offline | Back in under 3 s |
| Egress worker crashes | Restarts alone | Back in 3.5–5 s (1 s backoff + reconnect + first media) |
| Hub crashes | Hub restarted; every worker reconverges; platforms receiving again | ~7 s to all workers running |
| Stop | Every child process gone, hub included | Under 1 s |
| App/OS crash | Pidfile reaper kills the recorded orphan and leaves a same-binary process with a different start time, an unrecorded one, and a recycled pid alone | Tested with the real Windows process query |
| ffmpeg or hub missing, too old, missing codec/protocol; file or folder missing; port in use; secret missing | Preflight blocks Start with a specific diagnostic | Unit-tested parsers and checks |
| Wrong ingest key | Publisher rejected; pipeline keeps waiting | |
| Live edits | Adding or removing a destination touches only that egress; changing the encoder restarts the encoder alone while outputs stay connected; an invalid edit is refused and changes nothing | |

Not yet automated from §5.3: encoder can't keep up → *Degraded* (unit-tested with a fake process only); renderer crash/reload (needs M4); disk full.

### 14.2 Deviations from this document

| Area | Design | As built | Why |
|---|---|---|---|
| Electron shell | Part of M1 | Built in M4 (§14.8) | Engine-first was chosen; an empty shell had no value on its own |
| Recorder | Hub-native recording | An egress worker writing timestamped MKV segments | Per-output stats, restart isolation and stall detection for free; no overwrite on restart |
| Stages | A maximal chain of processing blocks collapses into one stage | As designed since the toolbox block set (§14.5): every filter block between a hub stream and an encoder runs in that encoder's process | Collapsing arrived with the first filter blocks |
| Source fallback | `alwaysAvailable` on live source paths whenever keep-alive is on | Only when an encoder reads that source. A direct (copy) output gets a warning instead | The hub's source fallback has its own format; without an encoder a platform would see a format flip, which is worse than a clean reconnect |
| Hub API access | Anonymous from localhost (as in M0) | Requires the engine credential | Stricter at no cost; no local process can reconfigure the hub without it |
| SRT pull → hub | Sources publish over RTSP | SRT pulls publish MPEG-TS over SRT | AAC in MPEG-TS has no global header and ffmpeg's RTSP muxer cannot write it. Found by the integration suite |
| Live reconfiguration | Unspecified | MediaMTX control API (`paths/add`, `paths/replace`, `paths/delete`, `global/patch`); full restart as fallback | Verified: adding or removing a path does not disturb other paths; changing the RTMP listener address restarts only the RTMP server |
| Bundled ffmpeg (decision 3) | Pinned build with override | Uses ffmpeg from PATH, `COIL_FFMPEG` override | Packaging work; stays with M5 |
| Tooling | Latest | Vite 6 / Vitest 3 | Chosen when the dev machine had Node 20.11 (newer majors need 20.19+). Node is 22.12+ since the Electron shell; nothing has needed the newer majors yet |

### 14.3 Known limitations

- **Codecs.** With source-loss keep-alive on, live ingest must be H.264 + AAC (the hub's fallback tracks are declared as such). The Encoder emits H.264 or H.265 with AAC; AV1 and Opus are not offered (§13.1: AV1 needs `-strict experimental` over RTSP and is dropped by MPEG-TS). A direct HEVC ingest now requests enhanced RTMP when available (§14.19). Receiver support still matters.
- **Sources without audio** produce a stage with no audio track, which will not match the slate. Not handled yet.
- **File inputs are copied into the hub, not transcoded.** Files whose audio is ADTS AAC in MPEG-TS hit the same muxer limit as SRT pulls did; MP4/MOV/MKV with AAC are fine. A pre-start probe of the file is the fix.
- **A non-looping file** ends as `completed`; a pipeline with an encoder then shows the slate until stopped.
- **B-frame ordering with wall-clock input timestamps** (§12) is still not asserted with a frame-counter source.
- **Drift:** per-worker drift is reported, but nothing acts on it yet (§5.1 leaves the policy to M3/M4).
- **Linux and macOS are untested locally.** CI runs the unit and integration suites on Linux; the POSIX orphan inspector (`ps`) has only parser tests.
- **Soak test** added in §14.19. Production hardware, the actual receiver chain and impaired links still need qualification.

### 14.4 M4 status (2026-11-10)

The editor was built first, against a browser, because the Electron shell was blocked on Node (below). The shell followed on 2026-11-11 and is described in §14.8; the table here is updated to match.

**Blocker (resolved 2026-11-11, when Node was upgraded).** Every supported Electron release (40 through 45) and electron-vite 4+ require Node ≥ 22.12 to install or run. The development machine had Node 20.11. Rather than stop, M4 was split: the UI and the host API were built against a transport-agnostic interface and ran over loopback HTTP in a browser. The Electron shell followed as a thin wrapper around the same server (§14.8).

| M4 item (§10) | Status |
|---|---|
| Canvas editor (palette, typed connections, generated config forms) | ✅ `apps/desktop`. Forms are generated from each block's zod schema; the canvas refuses connections the compiler would reject |
| Per-node health | ✅ State, frame rate, bitrate, uptime, speed, drift, restarts, last failure reason, per-block Restart |
| Plan-diff "Apply changes" | ✅ A bar states what applying will start, restart and stop, which blocks are interrupted, and how many keep running untouched |
| Logs panel | ✅ Per block, redacted, live |
| Save / load / autosave | ✅ Autosave to the state dir; Open and Export of pipeline JSON (never contains a key) |
| Platform presets | ✅ Twitch, YouTube, Facebook server URLs. Kick is not included: its ingest URL is per-account |
| Secrets | ✅ Keys go straight to the host and are never returned or written into a document. In the desktop app they are encrypted at rest with `safeStorage` (§14.8); in the browser they are held in memory only |
| Engine in `utilityProcess`, typed IPC | 🟡 The engine runs in a `utilityProcess`. The typed, zod-validated host API (`packages/schema/src/host.ts`) still travels over loopback HTTP, in the desktop app too; §14.8 says why |
| Preview player | ✅ Live picture and audio meters for any block, measured by the engine (§14.6). Listening to the sound is not included |
| Native file and folder pickers | ✅ A Browse button on every file and folder setting in the desktop app; typed in the browser |
| Renderer reload leaves the stream untouched (§5.3) | ✅ Tested in the real app: the window is reloaded while a pipeline runs and every process keeps its pid (`tools/desktop-smoke.mjs`) |

**The interim transport's security.** A local web server that can start processes is a known hazard, so the server (`packages/engine/src/host/server.ts`) binds 127.0.0.1 only; rejects requests whose `Host` header is not its own address (DNS rebinding); rejects API calls whose `Origin` is not its own (cross-site requests); requires a bearer token, delivered in the URL fragment and moved out of the address bar on load; serves the UI under a content security policy with no remote origins and no inline scripts; and resolves static paths inside its root (the MVP's `/../file` hole has a regression test). The API has no method that returns a secret or accepts a command line.

**Verified in a browser:** building File → Encoder → HLS by clicking and dragging, Start, all blocks live with statistics, a bitrate edit applied to the running pipeline (encoder restarted alone), Stop with no processes left, key entry showing only "saved", and the production build loading under the CSP with no console errors.

### 14.5 Toolbox block set (2026-11-10)

The block set grew from 9 to 27. The change that made it possible is the one §4.1 already described: an encode worker is one per *stage*.

**Stages.** A new block category, `filter`, covers everything that works on decoded pictures or sound. A filter block has no worker and no hub path; it returns a filter step, and the compiler gives every filter between a hub stream and an encoder to that encoder. A chain of any length is one ffmpeg: one decode, one encode. Consequences:

- A filter cannot feed an output directly (`graph.filterNeedsEncoder`); the editor refuses the connection.
- A filter that feeds two encoders runs in both, planned once per encoder, so a logo set to 15% of the width is 15% of *each* output.
- A worker's `nodeIds` lists its filters, so each filter block shows the health of the process it runs in, and editing a filter restarts only that encoder (measured: source and output PIDs unchanged).
- The encoder's output format stays fixed. The graph builder fits the picture to the output size just before the first block that draws in output pixels, and once more at the end if a later block changed the shape.

**Blocks added.** Inputs: URL pull (RTSP, RTMP, HLS/HTTP), UDP / multicast MPEG-TS, test signal. Filters: crop, rotate/flip, deinterlace, image overlay, text overlay, clock, colour adjust, colour space (BT.601 / full range / HDR10 / HLG → BT.709), 3D LUT, audio level, loudness (EBU R 128 single pass), audio delay, audio channels. Encoder: H.265 as well as H.264; NVIDIA, Intel, AMD and Apple hardware encoders; 23.976 / 29.97 / 59.94 as exact rationals; letterbox, fill-and-crop or stretch; drop/repeat or blended frame rate conversion. Outputs: RTSP publish, UDP / multicast MPEG-TS (optionally constant mux rate), and MP4 or TS recording.

**Found by running it** (each is now pinned by a test):

| Finding | Consequence |
|---|---|
| MediaMTX sends H.265 over RTMP only to a reader that declares it (enhanced RTMP `fourCcList`). Without that it logs `skipping track 1 (H265)` and the output is sound only, yet looks healthy | Outputs reading an H.265 stage pass `-rtmp_enhanced_codecs hvc1` |
| An H.265 slate file is accepted by `alwaysAvailableFile`, and outputs stay connected through an H.265 encoder kill | `SlateSpec` carries the codec; the slate is always rendered in software |
| ffmpeg 8.0's UDP receive thread (the default) delivered no data on Windows; the same stream arrived in Node, Python, PowerShell, and in ffmpeg with `fifo_size=0` | UDP inputs read the socket directly with a 4 MB kernel buffer |
| A hardware encoder being compiled in says nothing about the GPU. On the test machine `h264_qsv` and `h264_amf` are present and fail at open | Preflight encodes five frames with the chosen hardware encoder and refuses to start, with the fix, if that fails |
| A still image as a second input, with wall-clock timestamps on the live input only, composites correctly with `eof_action=repeat` | Image overlays cost no per-frame decode |
| Text needs escaping for both levels at which ffmpeg unescapes a filter graph | `filterValue`, tested against ffmpeg's own documented example and with `It's 100% [live], a:b; c\d` end to end |

**UDP input and firewalls.** A UDP input is the one place a worker, not the hub, listens for traffic from other machines. On Windows the firewall decides per program, so `ffmpeg.exe` needs an inbound allow rule before a stream from another machine arrives (the test machine has inbound *block* rules for it, which do not affect loopback). The installer work in M5 should add a scoped rule alongside the one for MediaMTX (§12).

**Not tested here:** Intel, AMD and Apple encoders (argument sets written from documentation; the pre-start probe is the safety net), multicast (unicast UDP only), HDR tone mapping on real HDR material (the chain runs; the result was not judged on a reference display), and Linux/macOS.

**Deliberately left out:** capture devices and screen capture (platform-specific and need device enumeration through the host API), AV1 and Opus, pull-style outputs served by the hub (SRT listener, RTSP/HLS/WebRTC playback), and anything with more than one live input per stage (mixing, switching, picture-in-picture).

### 14.6 Live preview and monitoring (2026-11-11)

Selecting a block while the pipeline runs shows the stream at that point: a picture, a true-peak meter per audio channel, momentary / short-term / integrated loudness, and a bitrate history.

**How.** A *monitor* is one on-demand ffmpeg per watched hub path. It reads the path over RTSP (it decodes, so RTSP is allowed), writes 640×360-box JPEGs at 15 fps to stdout as multipart, and runs the sound through `ebur128=peak=true`, whose ten-per-second log lines carry loudness and per-channel true peak. The engine parses both and hands them to a `PreviewSink`. The HTTP transport carries a preview as one long response of framed binary messages; an IPC transport can pass the same three callbacks.

This was chosen over playing the hub's HLS or WebRTC in the page:

| | Engine-side monitor *(built)* | Hub HLS in the page | Hub WebRTC in the page |
|---|---|---|---|
| Delay | well under a second | 2–4 s | sub-second |
| Codecs | anything ffmpeg decodes | whatever the browser's MSE decodes (H.265 is patchy) | H.264 only in practice |
| Audio levels | measured to EBU R 128, same numbers for every client, usable headless | browser's decoder, UI only | none: WebRTC cannot carry AAC |
| Cost | one small decode per watched stream, only while watched | a remux, plus a player library and looser CSP | a hub listener and credential exposed to the page |
| Hearing the sound | no | yes | no |

**Which stream a block is watched at.** An input or an encoder: the path it publishes. A picture or sound block: the output of the encoder it runs in, because that is the first point its result exists as a stream. An output: the path it reads, which is what it sends. The UI says so when the stream shown belongs to another block. An always-available path is watched even with nothing publishing, so the preview shows the slate exactly when viewers see it.

**Lifecycle rules** (each has a test):

- A monitor is not a worker: it is absent from the plan, the diff and the snapshot, and applying a document never touches it.
- Viewers of the same path share one process. The last viewer closing stops it.
- Over HTTP a preview lasts exactly as long as its connection, so a closed tab cannot leave a process behind.
- Stopping the pipeline stops every monitor before it returns; an open viewer is told, and resumes on the next start.
- No picture for 10 s is a stall, whatever the process is doing: kill and retry. Readings alone do not count.
- Monitor pids are in the same registry as workers, so a crashed engine's monitors are reaped on the next start.

**Bitrate.** ffmpeg reports no bitrate when it publishes over RTSP, which is every input and encoder. Those now show the rate the hub measures arriving on their path, so blocks, the inspector and the history graph have a figure for them. Outputs that write files still have none.

**Found by using it.** The first thing the meters showed was that the test signal's "−18 dBFS" tone read −21: ffmpeg's mono-to-stereo up-mix spreads a signal at −3 dB per channel. The tone is now copied to both channels and reads −18.1 dBTP / −18.1 LUFS, and an integration test holds it there.

**Not included:** listening to the sound, a larger or pop-out view, thumbnails on every block at once, waveform and vectorscope views, and alarms (black, freeze, silence, loudness out of range). The history graph lives in the editor and is lost on reload. Alarms are the natural next step: the monitor already decodes the stream, and `blackdetect`, `freezedetect` and `silencedetect` report through the same log.

### 14.7 Audio tracks and MPEG-TS identifiers (2026-11-11)

A stream through the hub can carry up to eight audio tracks. Tracks are chosen where a stream enters and where it leaves; in between, every track is carried.

| Where | Setting | What it does |
|---|---|---|
| File, URL, SRT pull and UDP inputs | *Audio tracks*: `1`, `2`, `spa`, `eng, spa`, `2, 1` | Which of the source's tracks to bring in, in order, by position or by language label (`-map 0:a:N`, `-map 0:a:m:language:xxx`) |
| RTMP and SRT ingest | *Audio tracks sent* | How many tracks the sender sends; the sender decides which |
| Test signal | *Audio tracks* | Generates that many, each with its own tone (1 kHz, 440 Hz, 880 Hz, …) |
| Encoder | none | Encodes every track it reads, each with the same settings and the same sound blocks |
| SRT, UDP, RTSP outputs and recordings | *Audio tracks*: `all` or `2, 1`; *Track languages*: `eng, spa` (not RTSP) | Which tracks to send, in order, and how to label them |
| RTMP and HLS outputs | *Audio track* | The one track these send |
| SRT and UDP outputs | Service name, provider and ID; PMT, video and first audio PID | The identifiers of the MPEG-TS they build |

**The number of tracks on every hub stream is known when the document is compiled**, which is why an input takes a list and never "all". Three things are planned from it: the encoder's fallback slate is rendered with the same number of (silent) tracks, the hub's own fallback on a source path declares the same number, and an output that asks for a track the stream does not carry is refused before anything starts (`output.audioTrackMissing`). With more than one track every map is strict: if a source lacks a track that was asked for, its worker fails with that reason rather than running on with a different set. A single first track stays optional, as before, so a source with no sound still plays.

**Measured on MediaMTX 1.21.2 with ffmpeg 8.0:**

| | Result |
|---|---|
| RTSP publish and read | All tracks, order kept |
| MPEG-TS over SRT, publish and read | All tracks, order kept |
| RTMP publish (an encoder sending two tracks) | Both arrive |
| RTMP read | **First audio track only**, unless the reader passes `-rtmp_enhanced_codecs mp4a`; then all, order kept. The hub notes the skipped tracks only in its own log |
| `alwaysAvailableFile` with a multi-track MP4, `alwaysAvailableTracks` with several audio entries | Accepted; readers see the same tracks offline and online, and stay connected across the switch |
| `-map 0:a:m:language:spa:0` | Refused by ffmpeg: a language cannot be combined with "the first of". A language that labels two tracks therefore brings in both |
| Language labels through the hub | Lost: neither RTSP nor the hub's MPEG-TS carries them. Hence labels are set at outputs |
| `-streamid`, `-mpegts_pmt_start_pid`, `-mpegts_service_id`, `-metadata service_name=` | Arrive as set; the PCR travels on the video PID |

So outputs keep reading RTMP (or SRT for MPEG-TS destinations) as before, and add `mp4a` to the enhanced-codec list when the stream has more than one track. A single-track pipeline compiles to exactly the commands it did before this change.

**PIDs go by position**, so an output with any PID set maps its streams explicitly (video first, then audio in the order chosen) and writes every PID out, so a chosen one cannot land on one of ffmpeg's defaults. Two streams on one PID, or a PID past 8186, is a compile error.

**Failure text.** ffmpeg ends a failed start with lines that say only that it failed ("Error opening output files: Invalid argument"). The supervisor now keeps the line before them, and words a missing track as such, so the block shows why.

**Limits.**

- Sound blocks and the encoder's audio settings apply to every track alike; there is no per-track processing, and no way to drop a track inside an encoder (choose at the input or the output instead).
- Ingest blocks cannot be asked what they will receive: nothing is there until the sender connects (see track detection below).
- If a language labels two tracks of a source, both come in and the stream has one more track than planned. An encoder then takes the first of them; a straight restream passes the extra one on.
- The preview meters the first audio track only.
- An ingest that sends fewer tracks than its block says leaves the encoder retrying with "a track this block is set to use is not in the stream it reads"; one that sends more has the extra ones ignored by encoders.
- RTMP and HLS outputs send one track. Multi-track RTMP (enhanced RTMP to a platform) and HLS with alternate audio renditions are not built.
- Input-side PID selection (`-map 0:i:0x101`) and choosing among several programs of one transport stream are not built.
- The integration suite runs several tracks through a file input, an RTMP ingest, the test signal, an encoder, and RTMP, UDP, RTSP, HLS and recording outputs. SRT ingest, SRT pull, URL and UDP inputs and the SRT output with several tracks are covered by unit tests and by the measurements above, not by an integration test of their own.

**Track detection.** Inputs that fetch a source themselves (file, URL, SRT pull, UDP) can be asked what it holds. *Detect tracks* under the *Audio tracks* field calls `source.probe` with the block's type and its settings as they stand in the form, saved or not. The block's `probe()` builds the ffprobe input arguments (the same transport options and login as its worker), the engine runs ffprobe with a 15-second limit, and the editor lists each audio track with its position, language, codec, channels and title. Clicking a track adds it to the field or takes it out; the list shows where each chosen track will sit in the stream.

- It is the same information the engine would act on, so the editor can say before start what would otherwise be a failed worker: a track number the source does not have, a language no track carries, and a language that labels two tracks (both would come in).
- A failed probe is an answer, not an error: the reply carries ffprobe's last line, redacted like any log line ("No such file or directory", "Connection refused").
- A UDP port or an SRT listener serves one reader. Those probes are marked `exclusive` and are refused while the pipeline has a worker for that block, rather than stealing the source from it. Files and URLs can be asked at any time.
- Nothing is cached and nothing is checked automatically: a source can change between the probe and the start, so the strict maps remain the safeguard. Preflight does not probe sources.
- Subtitle and caption tracks are listed too, with a note that nothing carries them yet.

### 14.8 Desktop shell (2026-11-11)

`apps/desktop/electron` wraps the editor and the engine in one Electron app (Electron 45, electron-vite 6). `npm run desktop` builds and opens it; `npm run package` produces an unpacked app.

```
Electron main ──fork──► engine process (utilityProcess)
   │  window, menu,          Engine + HostService + loopback host server
   │  key vault, quit        └─ hub, ffmpeg workers, monitors
   │
   └─ BrowserWindow (sandboxed page) ──HTTP on 127.0.0.1, bearer token──► host server
        preload: coilShell.pick()  ──IPC──► main: native file chooser
```

**What each part may do.**

| Part | Has | Does not have |
|---|---|---|
| Page (the editor) | The host API, over the same token-guarded loopback server a browser uses; one preload function that opens a file chooser and returns the chosen path | Node, Electron, `ipcRenderer`, any key's value, navigation to another origin, new windows, camera / microphone / notification permissions |
| Main process | The window, the encrypted key file, the decision to quit | The engine: it never runs ffmpeg or compiles a document |
| Engine process | Keys in memory, every child process | A window; its only inputs are a start message, a shutdown message and the host API |

**Deviation: HTTP was kept as the transport.** §8 planned typed IPC from the page to the engine. The shell instead starts the same loopback host server `coil serve` uses, inside the engine process, on a free port, and loads the window from it. Reasons: the server's checks (Host, Origin, bearer token, CSP) are already tested; the preview stream, events and static files need no second implementation; and the desktop app and the browser editor cannot drift apart, because they are one code path. The cost is a loopback port that exists while the app runs. Moving to IPC later is a new `HostClient` and a relay in main, with no change to the engine; it is in the backlog rather than done, because it removes a listener but adds no capability.

**Keys.** `SecretVault` (main) keeps `keys.json`: one `safeStorage` ciphertext per key, written atomically, never plain text. On launch main decrypts them and hands them to the engine process in its start message (not in argv or the environment, which other processes can read). When the editor sets or clears a key, the engine's store tells main, which rewrites the file. If the OS has no key store, nothing is written and the editor says keys last only for the session. The vault uses Electron's asynchronous `safeStorage` calls; the synchronous ones are deprecated in Electron 45.

**Lifecycle.**

- Closing the window is quitting, and quitting stops the pipeline: main asks the engine process to shut down and waits (20 s limit) until the hub and every worker are gone before it exits. If a pipeline is running, a dialog asks first, defaulting to "Keep running".
- A page reload does not involve the engine at all. The token survives in session storage and the editor re-syncs from the snapshot.
- If the engine process dies, main starts another (three attempts), which reaps what the old one left behind, and points the window at it. The pipeline is not restarted automatically: a stream that restarts unasked after a crash is a decision for the user.
- One instance at a time: a second launch focuses the first window, since two engines would fight over one state folder.
- Everything the app writes is under one folder next to the CLI's state dir (`%LOCALAPPDATA%\coil\desktop` on Windows): engine state, the Chromium profile, the autosaved pipeline and the key file. It is separate from the CLI's, so `npm run app` and the desktop app can run side by side.

**Build.** electron-vite bundles main, the engine process, the preload (CommonJS, as a sandboxed preload must be) and the editor into `out/`, with nothing left external, so a packaged app is `out/` plus `package.json` in an asar and carries no `node_modules`. MediaMTX ships as an extra resource; ffmpeg is still taken from PATH.

**Tested** by `tools/desktop-smoke.mjs`, which starts the real app with a state folder of its own and drives the window over the DevTools protocol: the page is sandboxed and has the chooser bridge; the token is out of the address; a key entered through the host API is on disk only as ciphertext and is still there after a restart; Start pressed in the window runs a three-process pipeline that writes HLS; a page reload leaves every pid unchanged; closing the window exits with code 0 and an empty process registry. It passes against both the built app and the packaged `win-unpacked` executable. The vault has unit tests with a stand-in cipher.

**Not tested or not done.** The native dialogs themselves (the file chooser, and the "a pipeline is running" prompt on quit) cannot be driven by the smoke test and have not been clicked through. Engine-crash recovery has not been exercised. No installer, no code signing, no bundled ffmpeg, no icon; macOS and Linux builds have not been run. The smoke test is not part of CI, which has no display.

### 14.9 Closed captions, and two things the test for them found (2026-11-12)

**The question** (from the backlog): do CEA-608/708 captions embedded in the video reach the destination? ffmpeg can carry and read such captions but cannot author them, so the test builds its own source: `packages/engine/test/captions.ts` writes an A/53 caption message in front of every picture of an H.264 stream, a new numbered line each second. Each branch of a pipeline is then recorded and read back.

| Path | Captions |
|---|---|
| Input straight to an output (RTMP read, recorded as MKV) | Intact |
| Input straight to an MPEG-TS output (SRT read, sent over UDP) | Intact |
| Encoder, H.264 software | Intact |
| Encoder, H.264 on an NVIDIA GPU | Intact |
| Encoder with an image composited in (`-filter_complex`) | Intact |
| Encoder at twice the source frame rate (30 to 60) | Intact, as ffmpeg's decoder reads them |
| Encoder, H.265 software | **Lost**, until the encoder was given `-a53cc 1`; intact since |
| Encoder at a lower frame rate (30 to 25) | **Damaged**: characters missing from every line |
| Through the hub's fallback slate | None, by nature: the slate has no captions |

So a straight restream never touches them, and the Encoder now carries them in both codecs. What cannot be fixed by a flag is frame-rate reduction: caption data is two bytes on each picture, and a dropped picture takes its bytes with it. ffmpeg's `ccrepack` filter did not recover them in either position tried. The editor says so where a source is found to have captions, and an integration test pins the limitation so that it is noticed if a later ffmpeg changes it.

*Detect tracks* reports embedded captions: the probe decodes about a second of pictures in the same ffprobe run and looks for caption data on them (ffprobe 8.0 no longer reports a per-stream caption flag).

**Not verified.** Captions were read back with ffmpeg's decoder only, not on a hardware receiver or a platform's player. Intel, AMD and Apple encoders were not run. 30 to 60 doubles the pictures, and whether a strict receiver accepts the resulting caption rate is unknown. Subtitle *tracks* (DVB subtitles, teletext) are still dropped; `docs/backlog.md`.

**A caution about the measuring tool.** ffmpeg's caption reader (`movie=…[out0+subcc]`) printed 2 lines out of 10 from an H.265 stream with closed GOPs in which every one of 299 frames carried caption data; decoding the same stream and re-encoding it as H.264 recovered all 10. The stream was right and the reader was not, which is why the test reads every recording through that re-encode.

**Found on the way: two encoders with the same output format could fail to start.** They share one fallback slate. Started together on a machine that had not rendered it yet, both rendered to the same temporary name and one failed with `ENOENT` on rename, failing the whole apply. `ensureSlate` now shares one render among concurrent callers. The captions test starts three such encoders on a fresh state folder.

**Found on the way: SRT and UDP outputs started five seconds late.** Left to itself ffmpeg studies an MPEG-TS input for five seconds before passing anything on, then releases those five seconds at once.

| Reading the hub over | Time to the first second of output |
|---|---|
| SRT, ffmpeg defaults | 5.1 s |
| SRT, `-analyzeduration 1000000` | 1.5 s |
| RTMP (unchanged) | 2.7 s |

One second still finds every track (checked with H.265, two-second keyframes, B-frames and three audio tracks), so outputs that read MPEG-TS from the hub now pass it. On 2026-11-16 the same was tried on RTMP reads, where it measured 0.7 s quicker on streams that were already running, and was taken out again the same day: on a stream that had just started, two outputs in the integration suite found the sound and not the picture, and went out without it. MPEG-TS names its tracks up front; over RTMP a track exists for the reader only once its first packet has come. RTMP reads keep ffmpeg's default. The gain is on every start and every restart of an SRT or UDP output, and the start-up burst a receiver has to swallow shrinks from five seconds of stream to one.

### 14.10 Custom fallback slate (2026-11-12)

The Encoder has two more settings: *Fallback text* (default "BE RIGHT BACK") and *Fallback picture* (a PNG or JPEG). A picture, if set, is shown whole and centred in the frame instead of the text card.

- The slate is still rendered once per stage format, in software, in exactly the stage's codec, size, frame rate and number of audio tracks; only its content changes. `SlateSpec` gains optional `text` and `image`, left out for the standard card so that an existing pipeline compiles as before and keeps its already rendered slate.
- Each text or picture gets a slate file of its own (a digest of both is in the file name), so two encoders with the same format but different slates never share one. A slate made from a picture is rendered again when the picture file is newer than it.
- The text goes through `filterValue` like any text drawn on the picture, and is drawn smaller when it would not fit the width. The picture path is checked before start like any other file setting.
- If the picture cannot be read the pipeline does not start, and says why; it does not fall back to the text card, since showing something other than what was chosen is worse than being told.

**Tested** with a file that plays once and ends: after it ends, the destination receives the chosen picture, the output's connection is never dropped, and the stream format is unchanged. A text with a colon, comma, apostrophe, semicolon and brackets renders.

**Before the source arrives.** By default an output waits for its encoder to be online, so nothing reaches a platform until there is a show. The Encoder's *Send the fallback before the source arrives* setting marks its stage `preRoll`, and the engine then lets that stage's readers start on the slate at once. Tested: with nobody sending, the destination receives the chosen picture; when the sender connects, the same output process and connection carry the live picture. The setting is in no process's identity, so `PlanDiff.settings` lists it for the editor, as `switches` does for a switch.

**Limits.** Changing the slate of a running pipeline reconfigures that stage's hub path. A video clip as the slate is not built.

### 14.11 Backup switch: the first block with two inputs (2026-11-12)

`switch.failover` takes a *main* and a *backup* source and passes one on. Automatic failover and return, and a manual hold on either source.

**It is a rule, not a process.** The alternatives were a relay process that copies whichever source is chosen into a hub path of its own, or switching inside one ffmpeg that decodes both sources. The relay adds a process and a copy to every pipeline with a switch, and a switch through it is still a restart; decoding both is the only way to a frame-accurate cut but doubles the decode cost and needs a control channel into a running filter graph. What was built instead costs nothing while it is not switching:

- The switch has no worker and no hub path. The compiler records it in `RunPlan.switches` (`main`, `backup`, mode, the two times) and marks every worker that reads through it with `backupReads` and `switch`.
- Such a worker's command is compiled for the main source. At each start the engine resolves the hub placeholder it reads to whichever source the switch is on (`ResolveContext.redirect`), so the engine still runs only what the compiler produced.
- Once a second, on the hub poll, each switch looks at whether its two hub paths have a real publisher and applies its rule (`stepSwitch`, pure). When it changes source the engine restarts the readers and nothing else.

Behind an Encoder that restart is the case the design already handles: the stage shows its fallback slate for a second or two and every output stays connected. An output wired straight to a switch is restarted itself and reconnects to its destination; the compiler warns (`switch.noEncoder`).

**The rule.**

| Situation | What happens |
|---|---|
| Main gone for less than *Switch to backup after* (default 3 s) | Nothing: the encoder rides it out on the hub's fallback |
| Main gone for that long, backup there | Switch to backup |
| Main gone, backup not there | Stay; switch the moment the backup appears |
| On backup, main back for *Return to main after* (default 10 s) | Return to main |
| On backup, main back but drops again within that time | Stay; the count starts over |
| On backup, backup lost, main there | Return at once |
| *Source* set to main or backup | Go there and stay, whatever happens |

Both delays exist for the same reason: a switch costs viewers a second or two of slate, so it should not be spent on a hiccup or on an encoder that is still reconnecting.

**What had to change to allow a second input.**

- The compiler gave every block one parent. A switch has `parent` (main) and `backup`; which is which comes from the edge's `targetHandle`, or the order of the edges in a hand-written file. Its two sources must each publish a stream (an input or an encoder), must carry the same number of audio tracks (`switch.trackMismatch`), and may differ in everything else. A reader is told the stream may be H.265 if either source is. A switch whose backup is fed by the switch itself is refused; that check is separate from the main-chain loop check, because the compiler must not recurse forever on it.
- A switch's settings are in no worker's identity, so changing them restarts nothing. That also made the editor think there was nothing to apply, so `PlanDiff` gained `switches`: the ids of switches whose rule changed.
- `Worker` takes its arguments from a function when they can differ between starts.
- A switch's health is which source it is on: `running` on main, `degraded` on backup, `waiting` when its current source is not there, with a line such as "Main lost · switching to backup in 2 s". Its preview is the source it is on.
- In the editor it has two labelled inputs; a connection dropped on the block takes main first, then backup.

**Tested** with two real RTMP publishers, one sending red and one blue, into a switch, an encoder and a destination: red on air; main killed, blue on air with the output's process and connection unchanged; main restarted, red again after the return time; then held on backup and on main by editing the running pipeline, with the reconciler reporting no start, stop or restart. In the editor: the block shows its state, a changed *Source* is offered as "Apply changes", and applying it moves the switch.

**Limits.**

- A switch is a restart of the encoder after it, so viewers see the slate for a second or two. It is not a cut. Frame-accurate switching needs both sources decoded in one process and is in the backlog under production features.
- Loss means no publisher on the hub path, unless the switch is set to act on faults as well (§14.15).
- Two sources per switch. Switches cannot be chained.
- A deliberate restart of the encoder by the user while main is briefly away does not influence the switch; only the sources' presence does.
- The state of a switch is kept across edits to the pipeline but not across Stop and Start: it starts on main.

### 14.12 Backup destination for RTMP outputs (2026-11-12)

An RTMP output can be given a *Backup server URL*. The block then compiles two commands for the same job, `argv` for the main server and `backupArgv` for the backup, with the same stream key.

- The engine picks one at each start from how many times in a row the output has failed: two tries at main, two at the backup, two at main again. After a run that worked the count starts over, so main is always the first one tried.
- An output that is healthy on the backup stays there. Returning to main by choice would mean dropping a working connection, which is the opposite of what a backup is for.
- The block shows "Sending to the backup server" while it is, and an alert is raised when it changes.
- The backup address may carry a query, because YouTube's does (`rtmp://b.rtmp.youtube.com/live2?backup=1`); the key is appended after it. The YouTube preset fills it in.

**Tested** with two stand-in platforms: main taken down, the stream arrives at the backup with the encoder untouched; main restored and the backup taken down, the stream returns to main.

**Limits.** RTMP outputs only; an SRT output with a backup is not built. Sending to both servers at once for redundancy is two output blocks, not this.

### 14.13 SRT for receivers: the first pull-style output (2026-11-12)

Every output so far pushed a stream somewhere. `output.srtListen` is the other direction: decoders, players and other machines call in and are sent the stream.

- **No process.** The hub already holds the stream and speaks SRT, so the block compiles to a `serve` entry on the hub path it is connected to, not to a worker. Any number of receivers can connect, and each gets the stream as the hub carries it: every audio track, captions included, and the fallback slate when the path is an encoder's and its source is away.
- **Its own credential.** The hub gets one more user, named after the block, whose key is the block's *Access key* and whose only permission is to read that one path. It cannot read another path, publish, or reach the control API. The engine's own credential still works from loopback only.
- **One listener.** The hub has one SRT listener, shared with SRT ingest blocks. The compiler's existing rule that they agree on port and exposure now covers these outputs, and the pre-start port check covers them too. Asking for network exposure moves that one listener off loopback, as an ingest does.
- **The address** (`srt://host:port?streamid=read:<path>:<block>:<key>`) is shown in the editor on request, through `listener.address`: the second host call, after `ingest.address`, that shows the user their own key.
- **Applying.** Adding or changing one restarts nothing and changes no path's configuration, only the hub's users, so it is reported in `PlanDiff.settings` for the editor.
- Straight after a Backup switch it is refused (`serve.afterSwitch`): a switch works by pointing processes at one of two streams, and this has no process to point.

**Tested** with real SRT callers: added to a running pipeline, the encoder and a recording keep their pids; a caller using the address the app gives out receives picture and sound; three callers at once all do; a wrong key, another path, and an attempt to publish with the key are all refused.

**Limits.** SRT only. Serving RTSP, low-latency HLS or WebRTC from the hub means opening listeners this design keeps on loopback, each with its own questions (RTSP credentials in URLs, HLS and WebRTC needing an HTTP origin), and they remain in the backlog. There is no per-receiver list or count on the block: the hub's reader count includes the pipeline's own readers. Encryption (an SRT passphrase) is not offered on this output.

### 14.14 Stream alarm (2026-11-13)

Everything else in a pipeline carries a stream faithfully, including a stream that has gone black, frozen or silent: to a process, those are healthy. `output.alarm` is the block that looks.

- **It connects like an output and sends nothing.** Its worker reads the hub over RTSP (it decodes, so RTSP is right), reduces the picture to 5 fps and 320 pixels wide, runs `blackdetect`, `freezedetect` and `silencedetect`, and writes to the null muxer. The cost is the decode.
- **The engine reads its log.** Each detector says when a fault begins and when it ends. `blackdetect` is the exception: it reports a black stretch only once it is over, so the frame metadata it sets is printed with `metadata=mode=print` to get the beginning. The detectors speak at `-loglevel info`, which this worker alone runs at.
- **What the user sees.** The block goes to `degraded` with a line such as "Black picture · No sound" (`NodeHealth.alarms` carries the same as a list), a warning is raised when a fault begins and a notice when it is over.
- **Two rules for saying it well.** A black picture is also a still one, so while black is showing "frozen" is neither shown nor announced. And the end of a black stretch is a change of picture, so a freeze running under it is taken to have ended with it; otherwise the two detectors' lines for the same instant read as a frozen picture that begins and ends at once.
- Each check has its own time, and 0 turns it off. Silence has a level, −50 dB by default.
- It is a worker, in the plan and supervised, not an on-demand monitor like the preview: an alarm has to be watching when nobody is. When its process ends, what it saw is forgotten and the next one starts clean.

**Tested** with a clip that has one of each fault at known times, played through the hub: the six announcements arrive in order (black, no sound, black over, frozen, sound back, frozen over), the block shows black and not frozen during the black stretch, and is clear at the end.

**Limits.**

- It watches the first audio track.
- On an encoder's stream, the fallback slate is a still picture with silent sound, so a lost source shows as "Frozen picture · No sound" after the set times. That is accurate, but it is not a separate "source lost" alarm.
- A Stream alarm block informs; it does not act. Acting on the same faults is a setting of the Backup switch (§14.15).
- No loudness-out-of-range alarm, no audio-video sync check, and nothing is sent outside the app (no e-mail, webhook or log of past alarms beyond the block's log).
- The picture checks use ffmpeg's defaults for how dark is black and how alike is still; they are not adjustable.

### 14.15 Failover on a bad picture or sound (2026-11-13)

A lost connection is the easy failure. The one that reaches air is an encoder that is still connected and sending black, a frozen frame or silence. The Backup switch's *Also switch on a bad picture or sound* setting covers it.

- With it on, the compiler gives the switch one process after all: a watcher on its main source, the same command as a Stream alarm (`watchCommand`), with one time for all three checks. It reads the main source whichever source is on air, which is how the switch learns that main is good again.
- The engine treats a main source with a fault as a main source that is not there. The pure rule (`stepSwitch`) did not change; it is simply told "not there", and the block and the alert say why: "On backup · main has a fault (black picture)".
- The watcher has already waited out the fault's own time, so the switch does not add *Switch to backup after* on top. Returning waits for *Return to main after* as always, counted from when the fault ends.
- The watcher's findings are the switch's business, so they raise no separate Stream alarm notices.

**Found while testing it: a stuck alarm.** When the main sender was replaced, its stream came back in a different format, ffmpeg rebuilt the watcher's filter chain, and the new detectors started from nothing: the old "black" was never reported over, and the switch stayed on backup for good. The same would have left a Stream alarm block raised for ever after any format change. A "Reconfiguring filter graph" line is now read as the end of the faults those detectors were tracking; one that is still there is found again within its own time. Clock-based input timestamps, tried first, did not help and were taken out again.

**Tested** with a sender that stays connected while its picture goes from a moving red field to black, and a blue backup: red on air; then blue, with the main ingest still showing as connected, the block reading "On backup · main has a fault (black picture)" and the output's process unchanged; then, with a good picture from main again, red after the return time.

**Limits.** One time for all three checks, and silence is always judged at −50 dB; a Stream alarm block has the finer settings. Only the main source is watched: a backup that is connected but black is still switched to. A source that is meant to be still or silent (a slide, a card) will read as a fault, so leave the setting off for those.

### 14.16 Camera and screen as inputs (2026-11-16)

Until now every input was a stream that already existed: something sent to the hub, a file, an address. `input.capture` and `input.screen` make one from this computer's own devices. Windows only for now.

| | `input.capture` | `input.screen` |
|---|---|---|
| Reads | A DirectShow video device, and optionally an audio device, opened as one input so they share a clock | ffmpeg's GDI grabber: the whole desktop, an area, or one window by title; optionally a DirectShow audio device |
| Settings | Device, audio input, capture size and rate (the device's own by default), bitrate | Window title or area, frame rate, pointer, shrink to at most 720 / 1080 / 1440 / 2160 lines, audio input, bitrate |
| Sound when no audio input is chosen | Silence | Silence |

- **They encode.** A device gives raw pictures, so these inputs are the one kind that compresses before the hub: libx264, `veryfast`, `zerolatency`, no B-frames, a keyframe every two seconds whatever the frame rate turns out to be. An Encoder after them sets what viewers get; straight to an output, this encode is the stream.
- **There is always a sound track.** With no audio input a paced silent one is added, because everything downstream (slates, the hub's stand-in, outputs) is planned for a stream that has sound.
- **A screen is shrunk only if it is taller than asked**, and then trimmed to even sides, which the encoder needs and a screen area need not have. The grabber stamps pictures with the time of day and the sound starts at zero, so both are rebased to zero to share a stream.
- **Choosing a device.** `devices.list` runs ffmpeg's own device listing and returns the names; the editor shows them under the field (*Find devices*) and fills the field on a click. A device whose kind ffmpeg cannot tell is offered as both picture and sound. Names go into `video=<name>:audio=<name>`, so a name with a colon or a quote is refused.
- **Before start**, the capture method must exist in this ffmpeg (`needs: device:dshow`, `device:gdigrab`), and a named device must be connected: "No camera or capture device called … is connected to this computer. Found: …". On another system the first check says capture is Windows only.

**Measured.** `gdigrab` delivered a 4480x1440 desktop at once. `ddagrab` (Desktop Duplication, cheaper) delivered nothing in the same session and hung until killed, with its frame duplication on; gdigrab is used. That session may have had a locked or sleeping display, so ddagrab is worth another look on a machine in use.

**Tested.** The screen input, end to end: an odd-sized 321x181 area arrives at a destination as 320x180 H.264 with AAC sound. The device list call; a camera name that does not exist is refused before start, by name. Unit tests pin both commands and the device list parser. In the editor, *Find devices* listed this machine's devices and a click filled the field.

**Not covered by any test: an actual camera or microphone.** No test opens one, by design, and none was opened while building this. The DirectShow command is the documented form and is checked for shape only.

**Tried by hand (2026-11-16).** The owner ran the desktop app and reported that a camera worked through this input. Which device, and at what size and rate, was not recorded. Still untried: a capture card, a chosen capture size or frame rate, and a microphone alongside the camera.

**Limits.** Windows only: Linux (V4L2, X11 or PipeWire) and macOS (AVFoundation) are not built. Monitors are not listed, so one monitor of several is captured by giving its area. Sound from the computer itself needs a loopback audio device; there is no built-in "what you hear". The whole desktop at full size costs real CPU with gdigrab.

### 14.17 Looking before sending, one block at a time, and names (2026-11-16)

Three things the owner asked for after first using the app:

1. Encoders and destinations start and stop one by one, without interrupting anything else.
2. Inputs, crops and overlays can be looked at before anything is sent. "The first time you see some of this cannot be when you are outputting already."
3. Every block can be given a name.

The first two are one mechanism.

**Run state.** Which blocks are off is neither document nor plan. It is what the operator has asked for since Start, like which source a Backup switch is on, and it lasts until Stop (`packages/engine/src/run.ts`, pure):

| | |
|---|---|
| `outputs: 'run' \| 'hold'` | `hold`: every output that sends or writes is off until it is started. Covers outputs added later too |
| `overrides` | What was asked of one block: run it, or stop it. Wins over the default |

- **A block is off** if it was stopped, or if everything that feeds it is off. So a stopped encoder takes its outputs off with it: sending the "be right back" slate for a stream stopped on purpose would be wrong. A Backup switch is off only when both its sources are.
- **Only encoders and outputs can be switched.** An input cannot: what goes out while a source is away is the fallback's job. Filters and switches have no process to stop.
- **The engine keeps two plans.** `full` is what the compiler produced. `current` is `full` without the workers of blocks that are off (`withoutOff`), and without the receivers of a listener output that is off. The reconciler diffs `current` as it always did, so starting or stopping a block is a diff of exactly that block's worker. Hub paths are untouched: the hub is not reconfigured, and a stopped encoder's stream can still be looked at.
- **An edit applied while running keeps what is off, off.** Stop forgets everything; the next Start runs everything.

**Preview is Start with the outputs held.** Inputs and encoders run, so any block can be watched (§14.6), and nothing is sent or recorded. A Stream alarm is not held: it only watches.

- **A held output's problems do not block.** A destination with no address yet, or no key, would stop Start. Held, it is left out of the plan with a warning (`compile(doc, { held })`), and its pre-start problems become warnings that end "(This block cannot start until then.)" (`softenOff`). Starting it later runs the checks for real.
- **A held output can be watched.** Previews resolve against `full`, so an output that has not started shows the stream it would send.

**Host API.**

| Call | What it does |
|---|---|
| `engine.apply { doc, outputs?: 'hold' }` | `outputs` counts only when starting |
| `engine.setRunning { on, off, allOutputs }` | Start or stop single blocks. Acts on the pipeline as last applied, never on unapplied edits. `allOutputs` ends a hold and starts every output that is off; one that cannot start yet is left off and returned in `skipped`, and the rest start |
| `engine.rename { names }` | See below |
| `engine.plan` reply: `canPreview` | Whether the pipeline would start with its outputs held, when Start itself is blocked |

**Keys.** `setRunning` keeps the values of keys that running workers already use, so a key changed since Start does not restart a block nobody touched. A block being started gets the key as it is now. This is why a held output with a wrong key can be corrected and then started without an Apply.

**What a client sees.** `NodeHealth.off` is `self` (stopped, or held) or `upstream`; the state is `stopped` and the detail says which: "Not started yet", "Stopped by you", "Off, because what feeds it is stopped". `EngineSnapshot.outputsHeld` is true while a hold is on.

**In the editor.** Next to Start there is **Preview**. While outputs are held a bar says nothing is being sent, and the toolbar offers **Start all outputs**. Encoder and output blocks carry a ▶ or ■ button while the pipeline runs, repeated in the inspector as Start / Stop. A block that is off is dimmed and reads "Off".

**Names.** A document node may carry `label` (1 to 60 characters). The compiler uses it in every message about the block and as its worker's label. It is outside the worker's identity, so a rename restarts nothing. Because a rename therefore makes no diff, the editor tells a running engine directly (`engine.rename`), and the engine's own messages (a destination retrying, an alarm, a switch) use the new name at once. In the editor the name is typed over the block's title in the inspector; the block shows the name with its kind underneath. Where a block is referred to in one word (the changes bar, the problems list) it is its name, or its id when it has none.

**Tested.** `run.test.ts`: the off rule, the cut-down plan (other workers' definitions identical, hub paths identical), a held unfinished output, names in the plan and outside identity. `running.itest.ts`, against a real hub and ffmpeg, with a stand-in platform: started held, nothing arrives at any destination for four seconds while the source and encoder run, with one destination not filled in and another missing its key; one output started, and the source and encoder keep their process ids; an output refused for a missing key, then started once the key is given; one output stopped, the other with the same pid and 0 restarts; "all outputs" starting what can start and naming what cannot; an edit applied without waking a stopped output; an encoder stopped and its output off with it, then back by itself when the encoder is started; an input refused, by the user's name for it; Stop forgetting it all.

**Tried by hand in the browser editor:** names on two blocks; Preview with an unfinished destination on the canvas; zero files in the HLS and recording folders while held; one output started (one new process, the other three unchanged) and stopped; Start all outputs, with a notice naming the one that could not start; an encoder stopped, both its outputs dimmed with no button of their own.

**Limits, and what was left out.**

- An input cannot be stopped by itself.
- Nothing about what is off is saved. After Stop, Start runs every block; a destination to keep configured but unused has to be stopped again each run, or deleted.
- One output cannot be started from a stopped pipeline in one click: Preview, then its ▶.
- Preview runs every encoder, because that is what there is to look at. That costs the CPU or GPU the real thing would. An encoder not wanted can be stopped.
- A picture or sound block is still watched at its encoder's result, not at its own point in the chain (§14.6).
- "Start all outputs" also starts outputs that were stopped by hand.
- The CLI has no way to hold outputs or to start and stop a block; these are host API calls.
- `tools/desktop-smoke.mjs` does not press Preview or a block's button.

### 14.18 Logo, icon and brand (2026-11-17)

[docs/brand.md](../brand.md) covers the name, the logo, colours and voice.

**Artwork.** `tools/brand.mjs` draws every file: the cord (three coils of a prolate trochoid on a straight lead, ending in a green dot), a wordmark drawn as one line to match it, the two-coil app icon, and the bitmaps. It runs under Electron (`npm run brand`), because a browser engine is the only SVG renderer the project already has, and writes the `.ico` itself (PNG images in an ICO container). The editor shows the logo in its toolbar and on the loading screen, and uses the icon as its favicon; the Electron window and taskbar use `icon.png`. The packaged executable still has Electron's icon, because `signAndEditExecutable` is off until there is code signing; `build/icon.ico` is in place for it and for the installer.

**Tested.** `npm run check` and `npm run test:desktop` (the built Electron app end to end). The editor looked at in the browser with the logo and favicon.

**Not tested.** The icon in a signed build or an installer, because neither exists yet.

### 14.19 Windows contribution and failover (2026-12-17)

**What changed.** The engine follows the byte count of each real publisher on fresh hub samples. It follows the selected input through upstream encoders too, so an encoder relaying a source slate cannot make that source look healthy. A switch counts the time since packets stopped arriving even if the transport closes much later. After 1.5 seconds without packets on an attached keep-alive source, its encoder can stand down and expose its format-matched fallback during a longer switch hold. A direct copy has no such protection. Actual downstream receipt still needs a receiver.

The main fault detector honours the configured black interval. FFmpeg's [blackdetect](https://ffmpeg.org/ffmpeg-filters.html#blackdetect) emits a start marker even on a 600 ms dip to black with the duration set to three seconds. A pending alarm now requires elapsed time and further decoder progress. The optional backup check adds one independent decode of the first video and audio tracks. It requires a full interval on one publisher with advancing video frames beyond the observation window. An early implementation watched only elapsed output time. Audio could qualify a frozen standby before the detector had examined enough pictures. Reconnecting, losing the decoder or losing media resets qualification. A manual hold still takes priority.

**Recovery and secrets.** One owner claims a state directory before stale children are considered for cleanup. Preflight checks path types, unicast UDP bindings, listener conflicts, key and SRT argument boundaries and FFmpeg capabilities. The engine confirms hub configuration before it commits a plan. A failed patch attempts to restore the prior configuration. A known listener change or uncertain hub state can still cause a restart. A partial watched file leaves the previous run in service. MediaMTX receives [password verifiers](https://mediamtx.org/docs/features/authentication) in the generated config. The engine masks raw and encoded secrets while old and new workers overlap. Keep keys out of document URL fields. Process arguments and the engine state directory still require local access controls.

**Supervision and operators.** Worker progress and switch decisions use monotonic time. The stalled-writer timeout is 9.5 seconds with a 250 ms check. Slow clients are disconnected at bounded queues. Rotation and batching keep file writes off the streaming path. Registry and log failures are visible. The desktop requests [application suspension prevention](https://www.electronjs.org/docs/latest/api/power-save-blocker) while running. The Program strip and Activity read from the last applied pipeline. The engine keeps the last 64 incidents across editor reloads and a rotating event log. The diagnostic export includes only selected fields with numeric references. Live Stop requires confirmation.

**Measured on Windows.** The initial abrupt SRT loss took 12.18 s to select standby with a two-second rule. The longest UDP receive gap was 9.89 s. A repeat with the change, FFmpeg 9.1 essentials and MediaMTX v1.21.2, selected backup at 2.47 s. Measured from sender removal, the first sustained backup pictures arrived over RTMP at 3.96 s, SRT at 4.28 s and UDP at 4.08 s. The return hold measured 4.15 s. The largest UDP datagram interval was 1.81 s. With a UDP main the take measured 2.26 s and the largest datagram interval was 1.66 s. All three output workers kept their process IDs through the SRT cut. These are individual 360p29.97 loopback observations. The switch restarts the reader, so a viewer can see a gap or fallback.

**Tested.** The [operator guide](../windows-contribution.md) describes the rehearsal and endurance commands. Independent decoders follow a colour patch, moving marker and tone. A second MediaMTX terminates SRT and RTMP and exposes each received path over RTMP. A UDP socket observes every transport packet, checks continuity and tracks 33-bit PCR base, PCR extension and DTS or PTS as applicable. The fixture checks service and stream IDs and audio language. See [H.222.0](https://www.itu.int/rec/T-REC-H.222.0-202308-S/en) for the underlying format. Clock steps here are stream values. Measuring PCR accuracy or jitter against a reference needs a separate analyser.

The focused source-switch, alarm and caption tests passed with FFmpeg 8.0 full and 9.1 essentials. In ten failing 60 fps recordings, CC1 pairs were present even though automatic field selection produced no lines. Explicit first-field selection recovered twelve consecutive lines per clip on both builds. A generated 60 fps fixture now starts on second-field padding. Further tests exercise direct HEVC over enhanced RTMP, SRT passphrase encoding, live key rotation, partial saves and port conflicts.

**Limits.** The lab does not exercise remote platforms, a lossy WAN, facility reference timing, production capture hardware, audio channel mapping beyond the tested layouts or a signed installation. A byte counter can advance on only one track. A still picture or silence may be intentional. The opt-in quality guard costs CPU and adds qualification time. Neither the activity view nor a synthetic soak establishes broadcast certification.

### 14.20 Operating the reviewed pipeline (2026-12-17)

**Held destinations.** The running plan omits stopped workers. A Preview edit to a held RTMP address used to produce an empty diff, leaving no Apply button. Starting the output then used the previous address. Compare held nodes in the complete document and worker plan, including incoming connections, added or removed nodes and folded filters. Ignore layout and labels. Apply records the change while the hold stays in place.

**Commands and routes.** Each successful Apply, hold, release or Stop assigns an opaque plan ID. The editor sends the ID it reviewed. The engine checks queued commands when they execute. Automatic source changes and progress reports keep the ID. A different document can reuse block names, IDs and even an identical worker plan. Keep the Program strip and global Stop tied to the applied pipeline, and suppress individual controls and flowing edges until the canvas matches. Animate only a selected, available switch input. Use amber and “On backup” for a healthy take.

**Tested on Windows.** Reproduced the missing settings diff, then ran a Preview edit through two loopback RTMP paths. The old path received zero bytes. The new one passed 64,000 bytes after explicit release with the same source process. Tested conflicting commands in the engine queue, host validation and switch rendering logic. In Electron, both Start controls were unavailable during an edit, Apply held the new HLS folder and explicit Start wrote its playlist. Read back the Activity download in a temporary profile and checked it for the known test markers.

**Endurance diagnostics.** A failed Windows run lost the original program PID before resource sampling and aborted without its last readings. The first fault now preserves up to eight recent observations, including both source clocks, ahead of any resource query. A deliberate SRT sender cutoff produced a failed finish record identifying the missing processes. The report contains synthetic roles and measurements only.

**Limits.** Plan IDs protect the editor's reviewed commands. A client that omits the optional guard still acts on the last applied plan. This is not a multi-user lock. The receiver measurements use local software decoders.

### 14.21 A local desktop rehearsal and the Windows package (2026-12-17)

**Built.** Load failover demo opens [the editable example](../../examples/failover-rehearsal.json) from a stopped, empty canvas. Start is explicit. It generates SMPTE colour bars at 640 × 360 with stereo tone, encodes them as the main feed and checks a moving test card as standby. A passive Stream alarm watches the selection. Frozen-picture detection is off on that alarm because the bars are intentionally still. The guided cut stops the actual Main encoder. Restore starts it again. Changes to media settings, blocks or wiring remove the guide. The guide also checks that the running pipeline has no destinations before operating the encoder.

**Windows package.** With resource editing disabled, File Properties identified Coil.exe as Electron 45.3.1. Using [electron-builder's Windows signing setting](https://www.electron.build/v26/docs/api/app-builder-lib.interface.windowsconfiguration/#signexecutable) keeps this build unsigned while retaining resources. The rebuilt executable reports Coil, The Coil authors and file version 2.0.0-alpha.0. All seven icon images from 16 through 256 pixels were present. The packaged MediaMTX executable and licence matched the fetched copies by SHA-256.

**Tested.** The Windows smoke test checks that loading the demo starts nothing, both audio meters are present, the selected input changes, preview pixels move on backup and the original bars return. It also runs the separate HLS and encrypted-key checks in a disposable profile. The [README screenshot](../failover-rehearsal.png) comes from this unpacked Windows build with generated media.

**Limits.** This local run does not exercise a physical encoder, a hardware receiver, a signed installer or another machine. The demo switch has an alarm downstream. Use the [contribution rehearsal](../windows-contribution.md) to test a program encoder and three actual senders.

### 14.22 Loss and recovery at a single destination (2026-12-18)

**Built.** `npm run test:network` uses the same two tests as the integration suite. The SRT exercise inserts a loopback UDP hop on one output of the contribution graph. It requests 10–18 ms delay in each direction, drops single datagrams and pairs, then cuts the whole path for at least 15 seconds. The RTMP and UDP receivers stay connected. Assertions cover the reference colour, motion, tone, output state, worker identity, UDP continuity and timestamp order. Only the SRT decoder reconnects.

**Measured.** Single Windows runs with FFmpeg 9.1 and MediaMTX v1.21.2. Drops are out of forward datagrams of at least 1,000 bytes. Retry time starts at the cut. Picture and sound time start when the path reopens and include joining the returned program. Audio is classified in 500 ms windows.

| Format | Drops / eligible | Pairs | Retry | Picture | Tone | Longest UDP gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 360p29.97 | 46 / 3,361 | 6 | 5.343 s | 1.953 s | 1.954 s | 92 ms |
| 720p59.94 | 190 / 13,431 | 26 | 5.431 s | 2.502 s | 2.491 s | 100 ms |
| 1080p59.94 | 294 / 20,639 | 41 | 5.357 s | 2.264 s | 1.798 s | 163 ms |

**Blocked RTMP receiver.** A Linux run took 20.754 seconds between pausing the relay and losing the sender PID, beyond the 20-second limit. The old check never timed the last FFmpeg advance separately. OS buffers can still accept data after a receiver stops reading. The regression test now uses an 8 Mb/s fixture, retains the 20-second limit and separately requires exit within 10 seconds of the last media advance. It checks a stall warning and fresh delivery after a single retry. On Windows the first two measurements were 10.083 / 9.670 seconds with FFmpeg 9.1 and 10.210 / 9.719 seconds with 8.0. Production timeouts are unchanged.

**Limits.** A stream can remain trapped in buffers for longer at low rates. Timing this test does not establish a bound for all bitrates. The injected delays are timer requests. Off-machine round-trip time, available bandwidth, hardware-decoder behaviour, lip sync and packet loss on the input still need a facility rehearsal.

### 14.23 Recording checks before taking a file live (2026-12-18)

**Reproduced.** On Windows with FFmpeg 9.1 a transport-stream recording containing AAC passed the readability check. RTSP then failed to write the header, the source retried and the output stayed on fallback. A video-only file had a running source but its encoder kept failing against the two-track fallback. Even a plain text file with an MP4 extension displaced the previous source.

**Built.** Preflight checks connected local recordings with a bounded FFprobe header read. The editor shows commands, changes and diagnostics from the same inspection. A successful apply keeps the checked headers for unchanged files. A rejected candidate cannot replace them. Stopping a block uses the current plan even if the drive has disappeared. Only a File input uses this inspection. No live UDP or SRT port is opened a second time.

MPEG-TS is identified by contents and published to the hub over local SRT. The picture and existing audio are copied. Missing and ambiguous audio selections block the edit. With the default selection and no sound in the file, `allowSilentVideo` explicitly permits a paced 48 kHz stereo track. It defaults off and emits a warning when used. The video determines the end of a one-shot play. A checked standby still has to meet the configured sound criteria.

**Tested.** Windows FFmpeg 8.0 and 9.1 played a transport stream named `recording.dat` through the encoder. The RTMP receiver saw the red reference patch and decoded 440 Hz after rejected changes to an unreadable file, a video-only file and a missing track. The applied ID and all three worker PIDs survived the refusals. An approved video-only MP4 then produced a blue patch and silent stereo samples, finished without looping and left the same output connected. In the unpacked desktop app, both Start and Preview were disabled until the silent track was approved. The warning remained visible and the displayed command included the generated track.

**Limits.** Inspecting a header does not certify every packet, codec or possible decoder. Keep recordings immutable while in use and play them through the intended chain. Changing a valid source can still interrupt the picture while the encoder reconnects. Sources received live must supply the expected audio tracks.

### 14.24 Keeping buffered audio intact (2026-12-19)

**Reproduced.** A Windows endurance run stopped on a UDP tone change after 21 minutes 50 seconds. UDP continuity and timestamp checks stayed clean. A separate investigation found a reproducible audio defect. With FFmpeg 9.1 a steady tone had quiet intervals up to 113 ms in decoded audio on loopback. Pausing a TCP reader and then releasing every queued packet produced entire half-second windows of silence. The original incident did not retain samples, so its exact cause remains unknown.

**Built.** Each audio track measures the difference between elapsed input time and elapsed sample count. The reader supplies either arrival or media timestamps (§14.25). Frames arriving in less than half their duration count as audio but do not steer the clock. The offset has to stay within 30 ms of a candidate for 90 ms before the encoder follows it. The [timestamp filter](https://ffmpeg.org/ffmpeg-filters.html#setpts_002c-asetpts) feeds a [resampler](https://ffmpeg.org/ffmpeg-resampler.html#Resampler-Options) that can correct sustained drift gradually and insert or trim samples for lasting gaps. The corrected samples receive consecutive timestamps relative to the first one.

**Tested.** On Windows with FFmpeg 8.0 and 9.1 the compiled filter preserved a 440 Hz tone when packets were grouped or released after a 780 ms pause. A gradual release over 220 ms also passed. Separate fixtures preserved the duration of missing audio of 64 and 533 ms within 5 ms. A five-minute simulated clock error of ±200 ppm left less than 20 ms of duration error in either direction. A local relay held the encoder input six times for 300–780 ms without discarding data. Both versions kept the tone on all three outputs through this exercise.

**Limits.** A receiver can still wait for late packets. This change cannot recover missing sound and adds a confirmation interval before correcting a step. The timing fixtures measure decoded sample continuity and total duration. Verify lip sync through every source change and the actual delivery path.

### 14.25 Contribution timestamps and receiver alignment (2026-12-21)

**Measured.** Audio and video can keep advancing at the same rate while staying far apart. A generated pulse on a 720p UDP input reached the local hub within 2 ms on the SRT reader, but about 195 ms apart when read over RTSP. A reference tone alone missed this error.

**Built.** An encoder whose input or alternate is SRT listener, SRT caller or UDP reads the hub over SRT with one second of analysis. MPEG-TS puts both tracks on a common timeline. This applies to the RTMP standby too, so a take only redirects the path. The encoder flushes its RTSP output promptly. Keeping that publisher on TCP lets the hub release the stage and take its slate when the encoder dies. Other inputs retain the original clock policy (§5.1).

**Tested.** The [marker reader](../../packages/engine/test/sync.ts) pairs the edges of a one-second picture patch and level change every three seconds. Windows FFmpeg 8.0 and 9.1 measured known offsets of −115, 0 and +155 ms within a frame plus one 10 ms sound window. The rehearsal and soak reject ambiguous, insufficient or out-of-range evidence. In the [two 720p trials](../releases/2.0.0-alpha.0.md#what-we-measured), the maximum absolute offset was 32 ms across all three paths in steady states. No sender restarted. The largest observed audio timestamp step across a cut was 1.69 s.

**Limits.** The ±100 ms marker limit is a local regression threshold. The reference repeats, so whole-period slips are invisible. A short sample between cuts cannot establish continuity through the cut. Rehearse long GOPs, source changes, reconnects, real receivers, interlacing, captions and hardware encoders on the intended route.

### 14.26 Unsigned Windows preview (2026-12-21)

**Built.** On x64 Windows, `npm run preview:windows` builds the desktop, checks the app archive against the current output, checks runtime files against the local Electron distribution and fetched MediaMTX, and collects notices for npm packages used in the bundles. It writes an app ZIP, a Git source ZIP and SHA-256 checksums under `apps/desktop/release/preview`. A build record names the commit, components and corresponding source archive. Archives require a clean tracked checkout. No Git tag, release, installer, publisher signature or external upload is created.

**Tested.** Check mode on Windows verified 76 packaged files and collected notices for 20 npm packages. The [preview guide](../windows-preview.md) is included as START-HERE.txt. To verify a candidate, extract into a fresh folder and run `node tools/desktop-smoke.mjs --exe "<folder>/Coil.exe"` from the checkout. Keep the source and checksum files alongside the download.

**Fresh checkouts.** `npm ci` does not unpack Electron 45, so packaging failed until something had launched it once. The package script now runs `install-electron` first. It checks the download against the checksums in the Electron package and does nothing when the runtime is already there.

**Limits.** The prerequisites include a compatible FFmpeg and FFprobe on PATH. The inventory covers application bundles and identifies the runtime and media hub. Review native component notices and redistribution, signing and clean-machine launch and rollback before wider distribution.

### 14.27 Checking saved endurance evidence (2026-12-21)

**Built.** `npm run report:soak -- --report <file.ndjson>` checks the saved run without launching FFmpeg, MediaMTX or an encoder. It expects the current run format and a minimum of 43,200 seconds by default. Checks cover the process list, limits, ordered samples, receiver counters, decoded markers and program, scheduled independent verification, duration, and a clean final record. Only the numeric measurements and a fixed status are printed. Keep the original test exit code separately.

**Tested.** A Windows two-minute pilot passed with an explicit 120-second minimum and was short against the default. Earlier source-loss and tone-failure reports were rejected. A 132-sample report without a final record remained incomplete. Unit fixtures include a missing hourly verification, a wrong program number, restarts, early audio, a quiet interval, an extra finish and unexpected private text.

**Limits.** The checker reads a local file of up to 64 MiB. It cannot prove the origin or completeness of unrecorded events. Historical reports without current evidence cannot produce a new pass. The exit code, exact build and a separate delivery check are still needed.

### 14.28 Waiting for the first keyframe (2026-12-21)

**Found by CI.** An encoder reading an SRT ingest could restart for 30 seconds without ever starting. Encoders on SRT and UDP sources read the hub over SRT and study it for one second (§14.25). Joined between keyframes, the picture has no known size after that second. ffmpeg's automatic stream choice then leaves it out, the encoder offers the hub sound only, and the hub refuses. Retries come at whole seconds, so against a two-second keyframe interval each one could miss by the same amount.

**Built.** `buildGraph` always names the picture and sound tracks. ffmpeg then waits for the keyframe, and the fallback slate plays until it comes.

**Measured.** Six starts at different moments for each interval, H.264 and AAC, through the hub with its stand-in stream on:

| Keyframe interval | ffmpeg chooses | Picture named |
|---|---|---|
| 1 s | 6 of 6 | 6 of 6 |
| 2 s | 3 of 6 | 6 of 6 |
| 4 s | 1 of 6 | 6 of 6 |
| 8 s | 0 of 6 | 6 of 6 |

A five-second look also found every picture, but made every start take more than five seconds.

**Tested.** The SRT ingest integration test now sends keyframes eight seconds apart.

**Limits.** A source is on the slate until its next keyframe, so a sender with long intervals returns slowly. Two seconds is a good setting for a contribution encoder.

### 14.29 Install FFmpeg from the app (2026-12-21)

**Why.** The Windows ZIP told people to put FFmpeg on PATH, without saying how. Bundling a GPL build would make whoever distributes Coil offer the matching source of FFmpeg and every library in it.

**Built.** The editor shows a bar when FFmpeg is missing, too old or broken, or lacks something the pipeline needs. **Install FFmpeg** downloads the gyan.dev 9.1 essentials build from its publisher's GitHub releases. `ffmpeg-install.ts` holds the address, size and SHA-256. Work happens in a side folder: download, compare, unpack `ffmpeg.exe`, `ffprobe.exe`, the licence and the notes with Windows' own `tar.exe`, then rename into `tools/ffmpeg-9.1` under the state folder. The engine uses the new copy at once. It goes before PATH, whose copy was not good enough, and after `COIL_FFMPEG`.

The host API gained `ffmpeg.status` and `ffmpeg.install`. Neither takes a parameter, so a page cannot choose what is downloaded. An install is refused while a pipeline runs, and closing Coil abandons it.

**Minimum version.** Preflight accepted FFmpeg 6, but no recorded test used anything before 8.0. It now requires 8. Builds from git carry no release number and are still accepted.

**Tested.** Unit tests cover a changed, longer or shortened file, a refused, failed or stalled download, closing in the middle, an incomplete archive and a real zip. `node tools/desktop-smoke.mjs --install-ffmpeg` hides this computer's FFmpeg and drives the real app.

**Limits.** Windows x64 only. There is no cancel button and no way to remove the copy from inside the app. A network that needs a proxy may block the download; the guide gives the `winget` command.

### 14.30 A server version in Docker (2026-12-26)

**Why.** People who run streaming tools mostly run them on servers. `coil serve` already ran the engine and the browser editor without Electron, but keys lived in memory and nothing came back after a restart.

**Built.** `serve --resume` records what is running in `app/running.json`: the pipeline as last applied, whether outputs are held, and what the operator switched on or off. It is written after each successful apply, start or stop of a block and rename, and deleted by Stop. It is separate from the autosaved pipeline, which can hold edits never applied. A damaged record starts nothing. The desktop app does not record or resume.

`serve --vault-key` keeps keys with the desktop's `SecretVault`, now in the engine package, under AES-256-GCM with a key derived from a file the operator supplies. The wrong file stops the start and leaves the saved keys alone. Keys given through the environment or a secrets file win and are not saved.

`Dockerfile` builds one bundled script, the editor and the pinned MediaMTX, on Ubuntu 26.04 for its FFmpeg 8 and Node 22. The process is not root. `compose.yaml` uses host networking, so the host server keeps all three of its checks and its loopback address, and an SSH tunnel is the way in.

**Tested.** `serve.itest.ts` kills a real server mid-stream and starts it again: the running output returned, the stopped one stayed off, an unapplied edit was ignored, a preview came back held, a stopped pipeline stayed stopped and a damaged record started nothing. `tools/docker-smoke.mjs` does the same to the container in CI, and checks that the editor cannot be reached on the machine's own network address.

**Limits.** No login or HTTPS. No published image. Not tested with a GPU, on ARM64, over a real SSH tunnel or on a cloud server. A pipeline refused at start is not tried again until the next restart. Two containers on one host collide on the editor's port and the state folder's lock.
