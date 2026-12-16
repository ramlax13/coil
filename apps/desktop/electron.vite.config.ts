import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

// Builds the three parts of the desktop app into `out/`:
//   out/main/index.js      the Electron main process
//   out/main/engine.js     the engine's utility process
//   out/preload/index.cjs  the window's preload script
//   out/renderer/          the editor, served to the window by the engine's host server
//
// Nothing is left external: the workspace packages export TypeScript source, and a self-contained
// `out/` is all a packaged app has to carry.
const cacheDir = join(tmpdir(), 'coil-electron-vite-cache')

export default defineConfig({
  main: {
    cacheDir,
    build: {
      externalizeDeps: false,
      outDir: 'out/main',
      rollupOptions: {
        input: { index: './electron/main.ts', engine: './electron/engine-process.ts' }
      }
    }
  },
  preload: {
    cacheDir,
    build: {
      externalizeDeps: false,
      outDir: 'out/preload',
      rollupOptions: {
        input: { index: './electron/preload.ts' },
        // A sandboxed preload script cannot be an ES module.
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    root: '.',
    cacheDir,
    plugins: [react(), tailwindcss()],
    build: {
      outDir: 'out/renderer',
      emptyOutDir: true,
      minify: 'esbuild',
      sourcemap: false,
      chunkSizeWarningLimit: 1000,
      rollupOptions: { input: 'index.html' }
    }
  }
})
