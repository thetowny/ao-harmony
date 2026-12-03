import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import {
  attachAoWsProxy,
  createAoHttpProxyMiddleware,
} from './server/aoProxyCore.mjs';

function aoSameOriginProxyPlugin(): Plugin {
  return {
    name: 'ao-same-origin-proxy',
    configureServer(server) {
      const insecure = process.env.AO_PROXY_INSECURE === '1';
      server.middlewares.use(createAoHttpProxyMiddleware({ insecure }));
      if (server.httpServer) {
        attachAoWsProxy(server.httpServer, { insecure });
      }
    },
    configurePreviewServer(server) {
      const insecure = process.env.AO_PROXY_INSECURE === '1';
      server.middlewares.use(createAoHttpProxyMiddleware({ insecure }));
      if (server.httpServer) {
        attachAoWsProxy(server.httpServer, { insecure });
      }
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), aoSameOriginProxyPlugin()],
  server: {
    host: true,
    port: 5173,
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    target: 'es2022',
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
