import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const buildId = randomUUID();

// Release provenance for dist/version.json. scripts/deploy-shared.mjs passes it in
// (it builds in a copy without .git); a build inside the checkout asks git.
function git(...args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}
const inCheckout = !process.env.TILLER_SOURCE_FINGERPRINT && git('rev-parse', '--show-toplevel') === import.meta.dirname;
const version = JSON.stringify({
  buildId,
  gitSha: process.env.TILLER_GIT_SHA || (inCheckout ? git('rev-parse', 'HEAD') : null),
  dirty: process.env.TILLER_GIT_DIRTY ? process.env.TILLER_GIT_DIRTY === '1' : inCheckout ? git('status', '--porcelain') !== '' : null,
  sourceFingerprint: process.env.TILLER_SOURCE_FINGERPRINT || null,
});

export default defineConfig({
  root: 'web',
  plugins: [react(), {
    name: 'tiller-build-version',
    transformIndexHtml() {
      return [{ tag: 'meta', attrs: { name: 'tiller-build', content: buildId }, injectTo: 'head' }];
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: version });
    },
    configureServer(server) {
      server.middlewares.use('/version.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(version);
      });
    },
  }],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    // noVNC (the laptop screen page) uses top-level await.
    target: 'es2022',
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./web/index.html', import.meta.url)),
        screen: fileURLToPath(new URL('./web/screen.html', import.meta.url)),
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.TILLER_DEV_API_URL || 'http://127.0.0.1:4173',
        changeOrigin: true,
        // Server-sent events must not be buffered by the dev proxy.
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            if (proxyRes.headers['content-type']?.includes('text/event-stream')) {
              proxyRes.headers['cache-control'] = 'no-cache, no-transform';
            }
          });
        },
      },
    },
  },
});
