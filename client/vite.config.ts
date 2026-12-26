import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const BUILD_VERSION = process.env.BUILD_VERSION || String(Date.now());

function versionManifestPlugin(version: string): Plugin {
  return {
    name: 'ews-version-manifest',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ version, builtAt: new Date().toISOString() }, null, 2),
      });
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [react(), versionManifestPlugin(BUILD_VERSION)],
  define: {
    __APP_VERSION__: JSON.stringify(command === 'build' ? BUILD_VERSION : 'dev'),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: [path.resolve(__dirname, './src/__tests__/setup.ts')],
    css: true,
    exclude: ['**/node_modules/**', 'server/**'],
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true,
      },
    },
  },
}));
