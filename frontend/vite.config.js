import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// host: true → bind 0.0.0.0 so teammates on the same Wi‑Fi/LAN can open
// http://<your-lan-ip>:5173 (Vite still proxies /api → backend on this machine).
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    watch: {
      ignored: ['**/.codex-tmp/**'],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
        proxyTimeout: 900000,
        timeout: 900000,
      },
      '/health': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      // The API documentation as Markdown; /docs itself is a page of this app.
      '^/(llms\\.txt|docs\\.md|docs/[^/]+\\.md)$': 'http://127.0.0.1:3001',
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'react-vendor': ['react', 'react-dom', 'react-router-dom'],
          'firebase-vendor': ['firebase/app', 'firebase/auth'],
          'charts-vendor': ['recharts'],
          'xlsx-vendor': ['xlsx'],
        },
      },
    },
  },
});
