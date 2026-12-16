import { spawn } from 'node:child_process'

/** The slice of a child process the supervisor uses. Small enough to fake in tests. */
export interface ChildHandle {
  readonly pid: number | undefined
  onStdout(cb: (chunk: Uint8Array) => void): void
  onStderr(cb: (chunk: Uint8Array) => void): void
  /** Called once when the process is gone and its output is drained. */
  onExit(cb: (code: number | null, signal: string | null) => void): void
  /** Called if the process could not be started at all. */
  onError(cb: (err: Error) => void): void
  writeStdin(data: string): void
  /** Hard kill. */
  kill(): void
}

export type SpawnFn = (command: string, argv: readonly string[], options?: { cwd?: string }) => ChildHandle

export const spawnProcess: SpawnFn = (command, argv, options) => {
  const child = spawn(command, [...argv], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(options?.cwd ? { cwd: options.cwd } : {})
  })
  // Writing 'q' to a process that has just exited raises EPIPE on the stream; that is not an error for us.
  child.stdin.on('error', () => {})
  return {
    get pid() {
      return child.pid
    },
    onStdout: (cb) => void child.stdout.on('data', cb),
    onStderr: (cb) => void child.stderr.on('data', cb),
    // 'close' rather than 'exit': it fires after stdio is drained, so the last stderr line is not lost.
    onExit: (cb) => void child.on('close', cb),
    onError: (cb) => void child.on('error', cb),
    writeStdin: (data) => {
      if (child.stdin.writable) child.stdin.write(data)
    },
    kill: () => void child.kill('SIGKILL')
  }
}
