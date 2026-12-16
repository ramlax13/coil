import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In development the editor is served by Vite and the API by the engine's host server (tools/dev.mjs
// starts both). Proxying keeps the browser on a single origin.
const api = `http://127.0.0.1:${process.env.COIL_API_PORT ?? 5174}`

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The repo may live under a sync client (OneDrive) that locks files while it syncs them. Keep Vite's
  // constantly rewritten cache out of its way.
  cacheDir: join(tmpdir(), 'coil-vite-cache'),
  server: {
    host: 'localhost',
    proxy: {
      '/rpc': { target: api, changeOrigin: true },
      '/events': { target: api, changeOrigin: true },
      '/preview': { target: api, changeOrigin: true }
    }
  },
  // One local app, loaded from disk: a single bundle is fine, so do not warn about its size.
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 1000 }
})
