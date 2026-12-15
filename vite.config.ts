import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./web', import.meta.url));

// The dashboard is a static SPA. `npm run build:web` emits it to dist/web, which the server serves.
// `npm run dev:web` runs Vite with a proxy to a locally running server (npm run dev) on PORT (default 5000).
export default defineConfig({
  root,
  plugins: [react(), tailwindcss()],
  build: {
    outDir: fileURLToPath(new URL('./dist/web', import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:5000', changeOrigin: false },
      '/ws': { target: 'ws://127.0.0.1:5000', ws: true },
      '/p': 'http://127.0.0.1:5000',
      '/r': 'http://127.0.0.1:5000',
      '/f': 'http://127.0.0.1:5000',
    },
  },
});
