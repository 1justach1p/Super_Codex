import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = process.env.SC_API ?? 'http://127.0.0.1:4680';

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/api': { target: api, changeOrigin: false, ws: false },
    },
  },
});
