# Contributing to Coil

## Licence

Coil is licensed under the GNU Affero General Public License, version 3 only ([LICENSE](LICENSE)). By sending a
contribution you agree that it is licensed under those terms.

## Setup

You need Node.js 22.12 or newer and `ffmpeg` 8 or newer (with `ffprobe`) on your PATH. New to the project? Read
[docs/handoff.md](docs/handoff.md) first.

```bash
npm install
```

```bash
npm run fetch-binaries
```

The second command downloads the pinned MediaMTX build into `.binaries/` and checks its SHA-256. It is only
needed for running pipelines and the integration tests.

## Checks

```bash
npm run check
```

Typecheck, lint and unit tests. Fast, and needs no external programs. Run it before every commit.

```bash
npm run test:integration
```

Starts real MediaMTX and ffmpeg processes and puts running pipelines through failures: killed encoders, killed
outputs, a killed hub, destinations that vanish or freeze, a source that drops. Takes eight to nine
minutes. Run it when you touch the supervisor, the hub manager, the engine, or any block's ffmpeg arguments.

```bash
npm run format
```

Applies Prettier. CI fails on unformatted files.

## Where things go

| You want to…                         | Look in                                    |
| ------------------------------------ | ------------------------------------------ |
| Add or change a block                | `packages/blocks/src/`                     |
| Change how a document becomes a plan | `packages/engine/src/compiler/compile.ts`  |
| Change what an edit restarts         | `packages/engine/src/reconciler/diff.ts`   |
| Change process supervision           | `packages/engine/src/supervisor/worker.ts` |
| Change how the hub is configured     | `packages/engine/src/hub/config.ts`        |
| Change a document or protocol shape  | `packages/schema/src/`                     |

The design, its rationale and the milestone plan are in
[docs/design/0001-runtime-architecture.md](docs/design/0001-runtime-architecture.md). The rules that are easy to
break, each from a measured failure, are in [CLAUDE.md](CLAUDE.md).

## Documentation

A feature is not finished until it is written down. Each one updates:

- a dated subsection in §14 of the design doc: what was built, what was measured, what was tested, what was
  **not** tested, and its limits;
- [docs/backlog.md](docs/backlog.md): take out what was built, add what was left out;
- the README, for anything a user sees;
- CLAUDE.md, when something was learned the hard way;
- [docs/handoff.md](docs/handoff.md), when the state of the project, an open decision or a convention changes.

## Adding a block

A block is defined once, in `packages/blocks/src/`:

```ts
export const myOutput = defineBlock({
  type: 'output.example',
  category: 'output',
  ui: { label: 'Example', description: 'What it does, in one line', icon: '📦' },
  config: z.object({
    host: host.meta({ title: 'Host' }),
    key: SecretRefSchema.optional().meta({ title: 'Key' })
  }),
  plan(config, ctx) {
    return {
      worker: {
        label: `Example → ${config.host}`,
        argv: [
          '-i',
          [ctx.hub(ctx.upstream, 'rtmp', 'read')],
          '-c',
          'copy',
          '-f',
          'flv',
          `rtmp://${config.host}/app`
        ],
        restart: 'always'
      }
    }
  }
})
```

Then add it to the `blocks` list in `packages/blocks/src/index.ts`, and add tests: the command it compiles to
(`compile.test.ts`) and, for anything that talks a new protocol, an end-to-end case
(`packages/engine/test/protocols.itest.ts`).

A block that changes the picture or the sound is a `filter`. It has no process of its own: it returns the ffmpeg
filters to add, and the compiler runs every filter in a chain inside the encoder that follows, so the stream is
decoded and encoded once however many blocks it passes through.

```ts
export const sharpenFilter = defineBlock({
  type: 'filter.sharpen',
  category: 'filter',
  ui: {
    label: 'Sharpen',
    description: 'Make edges crisper',
    icon: '🔪',
    summary: (c) => `Amount ${String(c.amount)}`
  },
  config: z.object({
    amount: z.number().min(0).max(2).default(0.5).meta({ title: 'Amount' })
  }),
  plan(config) {
    return { filter: { video: [`unsharp=5:5:${config.amount}`], needs: ['filter:unsharp'] } }
  }
})
```

A filter that draws at a position or size (a logo, text) sets `space: 'frame'` and reads the output size from
`ctx.frame`; one that changes the picture's shape sets `reshapes: true`. Cover a new filter by adding it to the
chain in `packages/engine/test/toolbox.itest.ts`, which runs them all through real ffmpeg.

Guidelines for `plan()`:

- Anything a user typed that ends up inside a filter (text, a file path) goes through `filterValue` or
  `filterPath` from `packages/blocks/src/fields.ts`. ffmpeg unescapes a filter graph twice.
- List the encoders, filters and protocols a command uses in `needs` (`'filter:drawtext'`, `'protocol:srt'`), so a
  build of ffmpeg that lacks one is reported before the pipeline starts.

- Build argv as an array. Never build a shell string, and never pass a user-supplied string through as an
  ffmpeg option. Validate URL schemes, hosts and paths in the config schema.
- Use `ctx.hub(...)` for hub URLs and `{ secret: id }` for secret values. Never read a secret's value.
- Outputs copy (`-c copy`) and read the hub over RTMP or SRT, not RTSP.
- Keep it pure: no filesystem access, no clock, no platform checks.

## Code style

- TypeScript strict; no `any`. Types come from zod schemas where a schema exists.
- Comments explain why, not what. If a line exists because of a measured failure, say so.
- Tests are named for the behavior they protect ("a destination going down affects only that destination").

## Commits

One logical change per commit, with a message that says what changed and why. A commit that adds an npm package
names it. Open a pull request against `main`.
