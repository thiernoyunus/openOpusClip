import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const backendTarget = env.VITE_PROXY_BACKEND || 'http://localhost:8000'

  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@remotion-src': path.resolve(__dirname, '../remotion/src'),
      },
      dedupe: ['react', 'react-dom', 'remotion', '@remotion/media',
        '@remotion/media-utils', '@remotion/player', '@remotion/web-renderer', 'zod'],
    },
    server: {
      // Honor a harness/host-assigned port (e.g. preview tooling) when PORT is
      // set; otherwise fall back to Vite's default (5173).
      port: process.env.PORT ? Number(process.env.PORT) : undefined,
      allowedHosts: [
        'openshorts.app',
        'www.openshorts.app'
      ],
      // xfwd passes the page's own host and the visitor's address on; the backend
      // checks both, and changeOrigin hides the host.
      proxy: {
        '/api': {
          target: backendTarget,
          changeOrigin: true,
          xfwd: true,
        },
        '/videos': {
          target: backendTarget,
          changeOrigin: true,
          xfwd: true,
        },
      }
    }
  }
})
