import type { ChildHandle, SpawnFn } from './process'

let nextPid = 1000

/** A scriptable stand-in for a child process, for supervisor tests. */
export class FakeChild implements ChildHandle {
  readonly pid = nextPid++
  readonly stdin: string[] = []
  killed = false
  exited = false
  /** When false, kill() is recorded but the "process" stays up until the test calls exit(). */
  diesWhenKilled = true
  private out: ((chunk: Uint8Array) => void) | undefined
  private err: ((chunk: Uint8Array) => void) | undefined
  private exitCb: ((code: number | null, signal: string | null) => void) | undefined
  private errorCb: ((err: Error) => void) | undefined

  constructor(
    readonly command: string,
    readonly argv: readonly string[]
  ) {}

  onStdout(cb: (chunk: Uint8Array) => void): void {
    this.out = cb
  }
  onStderr(cb: (chunk: Uint8Array) => void): void {
    this.err = cb
  }
  onExit(cb: (code: number | null, signal: string | null) => void): void {
    this.exitCb = cb
  }
  onError(cb: (err: Error) => void): void {
    this.errorCb = cb
  }
  writeStdin(data: string): void {
    this.stdin.push(data)
  }
  kill(): void {
    this.killed = true
    if (this.diesWhenKilled) this.exit(null, 'SIGKILL')
  }

  /** Emit one ffmpeg progress block. */
  progress(outTimeUs: number | 'N/A', extra: Record<string, string | number> = {}): void {
    const lines = [
      `out_time_us=${outTimeUs}`,
      ...Object.entries(extra).map(([k, v]) => `${k}=${v}`),
      'progress=continue'
    ]
    this.out?.(Buffer.from(lines.join('\n') + '\n'))
  }
  stdout(text: string): void {
    this.out?.(Buffer.from(text))
  }
  /** Emit raw bytes on stdout, for processes whose output is not text. */
  stdoutBytes(chunk: Uint8Array): void {
    this.out?.(chunk)
  }
  stderr(text: string): void {
    this.err?.(Buffer.from(text))
  }
  exit(code: number | null, signal: string | null = null): void {
    if (this.exited) return
    this.exited = true
    this.exitCb?.(code, signal)
  }
  fail(err: Error): void {
    this.errorCb?.(err)
  }
}

/** A spawn function that hands out FakeChild instances and remembers them. */
export function fakeSpawner(): { spawn: SpawnFn; children: FakeChild[]; last: () => FakeChild } {
  const children: FakeChild[] = []
  return {
    children,
    spawn: (command, argv) => {
      const child = new FakeChild(command, argv)
      children.push(child)
      return child
    },
    last: () => {
      const child = children[children.length - 1]
      if (!child) throw new Error('nothing has been spawned')
      return child
    }
  }
}
