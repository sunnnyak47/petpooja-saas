import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

// Use './' base for Electron (file:// protocol), '/' for Vercel/web
const isElectron = process.env.BUILD_TARGET === 'electron';

export default defineConfig({
  plugins: [react()],
  base: isElectron ? './' : '/',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    // Route-level React.lazy splitting lives in src/App.jsx; vendor chunks
    // below keep framework code cacheable across app releases.
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (/[\\/](react|react-dom|react-router-dom|react-router|scheduler)[\\/]/.test(id)) return 'vendor-react';
          if (/[\\/](@reduxjs|react-redux|@tanstack|axios|idb-keyval)[\\/]/.test(id)) return 'vendor-data';
          if (/[\\/](socket\.io-client|engine\.io-client|socket\.io-parser|engine\.io-parser)[\\/]/.test(id)) return 'vendor-realtime';
          if (/[\\/](lucide-react|react-hot-toast|clsx|qrcode\.react)[\\/]/.test(id)) return 'vendor-ui';
          return undefined;
        },
      },
    },
  },
  server: {
    port: 3001,
    proxy: {
      '/api': { target: 'http://localhost:5001', changeOrigin: true },
      '/socket.io': { target: 'http://localhost:5001', ws: true, changeOrigin: true },
    },
  },
});
