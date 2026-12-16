import type { ShellApi } from '../../electron/protocol'

/**
 * What the desktop app adds to the page, when the editor is running inside it.
 * In a browser this is undefined and the editor does without: paths are typed.
 */
export const shell: ShellApi | undefined =
  typeof window === 'undefined' ? undefined : (window as unknown as { coilShell?: ShellApi }).coilShell
