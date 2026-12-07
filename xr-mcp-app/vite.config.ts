import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import basicSsl from '@vitejs/plugin-basic-ssl'

// HTTPS (self-signed) is what lets a headset on the LAN use the camera and microphone.
// Over USB (`adb reverse tcp:PORT tcp:PORT`) the headset reaches this server as localhost, which
// browsers treat as secure on plain http: `vite --mode usb` skips the certificate and its warning page.
export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === 'usb' ? [] : [basicSsl()])],
  server: {
    host: true,
    port: 5174,
    proxy: {
      '/mcp': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/citibike-mcp': {
        target: 'http://localhost:3002',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/citibike-mcp/, '/mcp'),
      },
      '/crackstreams-mcp': {
        target: 'http://localhost:3003',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/crackstreams-mcp/, '/mcp'),
      },
      '/proxy': {
        target: 'http://localhost:3003',
        changeOrigin: true,
      },
      '/ws/voice': {
        target: 'ws://localhost:8000',
        ws: true,
      },
      '/detect': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
    },
  },
}))
