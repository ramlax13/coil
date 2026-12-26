import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerSaveBlocker,
  safeStorage,
  session,
  shell,
  utilityProcess
} from 'electron'
import type { MenuItemConstructorOptions, UtilityProcess } from 'electron'
import { defaultStateDir, findFetchedMediamtx } from '@coil/engine/binaries'
import { isFromEngine } from './protocol'
import type { StartMessage, ToEngine } from './protocol'
import { SecretVault } from '@coil/engine/vault'

/**
 * The desktop shell: one window around the editor, and the engine in a
 * process of its own.
 *
 * The window is an ordinary sandboxed page. It gets the editor from the
 * engine's loopback host server, exactly as a browser does, and the only thing
 * the shell adds to it is a file chooser. Everything that can start a process
 * stays in the engine process; everything that can read a key stays here and
 * there, never in the page.
 */

// Everything this app writes lives in one folder outside any synced or roaming location: the
// engine's working files, the browser profile, and the encrypted keys (which are tied to this
// machine anyway). COIL_DESKTOP_DIR points a test run at a folder of its own.
const base = process.env.COIL_DESKTOP_DIR ?? join(dirname(defaultStateDir()), 'desktop')
const stateDir = join(base, 'engine')
app.setName('Coil')
app.setPath('userData', join(base, 'profile'))

const here = import.meta.dirname
const ENGINE_STOP_TIMEOUT_MS = 20_000
const MAX_ENGINE_RESTARTS = 3

let window: BrowserWindow | null = null
let engine: UtilityProcess | null = null
let editorOrigin = ''
let vault: SecretVault
let pipelineRunning = false
let powerBlocker: number | undefined
function setPipelineRunning(running: boolean): void {
  pipelineRunning = running
  if (running && powerBlocker === undefined) powerBlocker = powerSaveBlocker.start('prevent-app-suspension')
  if (!running && powerBlocker !== undefined) {
    powerSaveBlocker.stop(powerBlocker)
    powerBlocker = undefined
  }
}
let engineRestarts = 0
/** Set once the engine has been stopped on purpose: from then on windows may close and the app may exit. */
let leaving = false
let askingToQuit = false

function mediamtxPath(): string | undefined {
  const exe = process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx'
  const packaged = join(process.resourcesPath, 'binaries', exe)
  if (app.isPackaged && existsSync(packaged)) return packaged
  // From a checkout: the copy `npm run fetch-binaries` put in `.binaries/`.
  return findFetchedMediamtx(app.getAppPath())
}

/** Start the engine process and resolve with the editor's address once its host server is listening. */
function startEngine(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(join(here, 'engine.js'), [], {
      serviceName: 'Coil engine',
      stdio: 'inherit'
    })
    engine = child
    let ready = false
    const mediamtx = mediamtxPath()
    const start: StartMessage = {
      type: 'start',
      stateDir,
      appDir: join(base, 'app'),
      staticDir: join(here, '..', 'renderer'),
      secrets: vault.all(),
      secretsPersist: vault.persistent,
      ...(mediamtx ? { mediamtx } : {})
    }
    child.once('spawn', () => child.postMessage(start satisfies ToEngine))
    child.on('message', (data: unknown) => {
      if (!isFromEngine(data)) return
      switch (data.type) {
        case 'ready':
          ready = true
          resolve(data.url)
          break
        case 'status':
          setPipelineRunning(data.running)
          break
        case 'secret-set':
          vault.set(data.id, data.value)
          break
        case 'secret-delete':
          vault.delete(data.id)
          break
        case 'fatal':
          if (!ready) reject(new Error(data.message))
          break
        case 'stopped':
          break
      }
    })
    child.once('exit', (code) => {
      if (engine === child) {
        engine = null
        setPipelineRunning(false)
      }
      if (!ready) return reject(new Error(`The engine process ended before it was ready (code ${code})`))
      if (!leaving) void recoverEngine()
    })
  })
}

/**
 * The engine process died on its own. Start another: on its way up it stops whatever the old one
 * left running, and the window is pointed at the new one. The pipeline is not restarted for the
 * user; what they had is on the canvas.
 */
async function recoverEngine(): Promise<void> {
  if (++engineRestarts > MAX_ENGINE_RESTARTS) {
    dialog.showErrorBox('Coil', 'The engine keeps stopping unexpectedly. The app will close.')
    leaving = true
    app.quit()
    return
  }
  try {
    await showEditor(await startEngine())
    if (window) {
      void dialog.showMessageBox(window, {
        type: 'warning',
        message: 'The engine stopped unexpectedly and has been restarted.',
        detail:
          'Anything that was streaming has stopped. Your pipeline is still on the canvas: press Start to run it again.'
      })
    }
  } catch (err) {
    dialog.showErrorBox('Coil could not restart its engine', err instanceof Error ? err.message : String(err))
    leaving = true
    app.quit()
  }
}

/** Ask the engine to stop everything it started, and wait until it has. */
function stopEngine(): Promise<void> {
  const child = engine
  if (!child) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // It did not stop in time. Its children are in its registry and are reaped on the next start.
      child.kill()
      resolve()
    }, ENGINE_STOP_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.postMessage({ type: 'shutdown' } satisfies ToEngine)
  })
}

/** Closing the app ends the stream, so say so first when one is running. */
async function requestQuit(): Promise<void> {
  if (leaving || askingToQuit) return
  askingToQuit = true
  try {
    if (pipelineRunning && window) {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['Stop and quit', 'Keep running'],
        defaultId: 1,
        cancelId: 1,
        message: 'A pipeline is running.',
        detail: 'Quitting stops every input, encoder and output.'
      })
      if (response !== 0) return
    }
    leaving = true
    await stopEngine()
    // A key entered a moment ago must be on disk before the process goes.
    await vault.flush()
    app.quit()
  } finally {
    askingToQuit = false
  }
}

async function showEditor(url: string): Promise<void> {
  editorOrigin = new URL(url).origin
  if (!window) {
    window = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 960,
      minHeight: 600,
      show: false,
      title: 'Coil',
      // The executable keeps Electron's icon until the build edits it (with code signing); the
      // window and taskbar show Coil's.
      icon: join(here, '..', 'renderer', 'icon.png'),
      backgroundColor: '#020617',
      webPreferences: {
        preload: join(here, '..', 'preload', 'index.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false
      }
    })
    window.once('ready-to-show', () => window?.show())
    window.on('close', (event) => {
      if (leaving) return
      event.preventDefault()
      void requestQuit()
    })
    window.on('closed', () => (window = null))
    // The window shows the editor and nothing else: no other site, no pop-ups.
    window.webContents.on('will-navigate', (event, target) => {
      if (new URL(target).origin !== editorOrigin) event.preventDefault()
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  }
  await window.loadURL(url)
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [{ label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => void requestQuit() }]
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        // Reloading the page does not touch the engine: the editor reconnects and shows what is running.
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Help',
      submenu: [{ label: 'Open the log folder', click: () => void shell.openPath(join(stateDir, 'logs')) }]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

if (!app.requestSingleInstanceLock()) {
  // Two engines would fight over the same working files. Bring the first window forward instead.
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!window) return
    if (window.isMinimized()) window.restore()
    window.focus()
  })

  app.on('before-quit', (event) => {
    if (leaving) return
    event.preventDefault()
    void requestQuit()
  })
  app.on('window-all-closed', () => app.quit())

  void app.whenReady().then(async () => {
    vault = await SecretVault.open(join(base, 'keys.json'), {
      available: () => safeStorage.isAsyncEncryptionAvailable(),
      encrypt: (text) => safeStorage.encryptStringAsync(text),
      decrypt: async (data) => {
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(data)
        return { text: result, stale: shouldReEncrypt }
      }
    })

    // The editor needs no camera, microphone, location or notifications. It may copy to the clipboard.
    session.defaultSession.setPermissionRequestHandler((_contents, permission, allow) =>
      allow(permission === 'clipboard-sanitized-write')
    )

    // The one thing the page may ask of the shell. The answer is a path the user picked, nothing more.
    ipcMain.handle('shell:pick', async (event, kind: unknown, current: unknown) => {
      const frame = event.senderFrame
      if (!window || !frame || new URL(frame.url).origin !== editorOrigin) return null
      const result = await dialog.showOpenDialog(window, {
        properties: kind === 'directory' ? ['openDirectory', 'createDirectory'] : ['openFile'],
        ...(typeof current === 'string' && current ? { defaultPath: current } : {})
      })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    })

    buildMenu()
    try {
      await showEditor(await startEngine())
    } catch (err) {
      dialog.showErrorBox('Coil could not start', err instanceof Error ? err.message : String(err))
      leaving = true
      app.quit()
    }
  })
}
