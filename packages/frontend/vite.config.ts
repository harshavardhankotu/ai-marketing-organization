import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const disableHmr = process.env.DISABLE_HMR === 'true' || Boolean(process.env.CONTROL_PLANE_PORT);
const BACKEND_ORIGIN = 'http://127.0.0.1:3001';
let lastBackendHealthyAt = 0;

async function isBackendListening(): Promise<boolean> {
  try {
    const res = await fetch(`${BACKEND_ORIGIN}/api/health`, {
      signal: AbortSignal.timeout(300)
    });
    if (res.ok) {
      lastBackendHealthyAt = Date.now();
      return true;
    }
  } catch {}
  return false;
}

async function waitForBackend(maxWaitMs = 10000): Promise<boolean> {
  if (Date.now() - lastBackendHealthyAt < 2000) return true;
  if (await isBackendListening()) return true;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (await isBackendListening()) return true;
  }
  return false;
}

function waitForBackendProxyPlugin(): Plugin {
  return {
    name: 'wait-for-backend-api-proxy',
    configureServer(server) {
      server.middlewares.use(async (req, _res, next) => {
        if (req.url && req.url.startsWith('/api')) {
          await waitForBackend(10000);
        }
        next();
      });
    }
  };
}

export default defineConfig({
  plugins: [react(), waitForBackendProxyPlugin()],
  resolve: {
    alias: {
      '@ai-marketing/shared': path.resolve(__dirname, '../shared/src')
    }
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts: true,
    hmr: disableHmr ? false : undefined,
    proxy: {
      '/api': {
        target: BACKEND_ORIGIN,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('error', (_err, _req, res) => {
            lastBackendHealthyAt = 0;
            if (res && 'writeHead' in res && !res.headersSent) {
              // Use HTTP 425 (not 502/503/504) so outer reverse-proxy error_page rules
              // do not intercept and overwrite this JSON payload with warmup HTML.
              res.writeHead(425, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                success: false,
                error: 'BACKEND_STARTING',
                message: 'Backend service is starting or reloading; please retry shortly.'
              }));
            }
          });
        }
      }
    }
  }
});