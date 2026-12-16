import { contextBridge, ipcRenderer } from 'electron'
import type { ShellApi } from './protocol'

// Runs in the window before the editor, in a sandbox. It hands the page one function and no access
// to Node or to Electron: the page cannot reach `ipcRenderer`, only call what is listed here.
const api: ShellApi = {
  pick: (kind, current) => ipcRenderer.invoke('shell:pick', kind, current) as Promise<string | null>
}

contextBridge.exposeInMainWorld('coilShell', api)
