import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

console.log('================================================================');
console.log('🚀 Launching SmileKraft Dental AI Marketing Organization (DEV)');
console.log('📡 Backend: http://localhost:3001');
console.log('🌐 Frontend: http://localhost:3000');
console.log('================================================================\n');

const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';

// Ensure workspace packages @ai-marketing/shared and @ai-marketing/sitefix-core are compiled before dev:backend / dev:frontend boot
const sharedEntry = path.resolve(process.cwd(), 'packages/shared/dist/index.js');
if (!fs.existsSync(sharedEntry)) {
  console.log('🔧 Building @ai-marketing/shared before starting dev servers...');
  const sharedBuild = spawnSync(npmCmd, ['run', 'build', '--workspace=packages/shared'], {
    stdio: 'inherit',
    shell: true
  });
  if (sharedBuild.status !== 0) {
    console.error('❌ Failed to build @ai-marketing/shared');
    process.exit(sharedBuild.status || 1);
  }
}

const sitefixCoreEntry = path.resolve(process.cwd(), 'packages/sitefix-core/dist/index.js');
if (!fs.existsSync(sitefixCoreEntry)) {
  console.log('🔧 Building @ai-marketing/sitefix-core before starting dev servers...');
  const sitefixCoreBuild = spawnSync(npmCmd, ['run', 'build', '--workspace=packages/sitefix-core'], {
    stdio: 'inherit',
    shell: true
  });
  if (sitefixCoreBuild.status !== 0) {
    console.error('❌ Failed to build @ai-marketing/sitefix-core');
    process.exit(sitefixCoreBuild.status || 1);
  }
}

let backend = null;
let frontend = null;
let isCleaningUp = false;
let backendRestartTimer = null;
let frontendRestartTimer = null;
let frontendRestartAttempts = 0;

const rootDir = process.cwd();
const backendDir = path.resolve(rootDir, 'packages/backend');
const frontendDir = path.resolve(rootDir, 'packages/frontend');
const tsxBin = path.resolve(rootDir, 'node_modules/tsx/dist/cli.mjs');
const viteBin = path.resolve(rootDir, 'node_modules/vite/bin/vite.js');

function killChild(child) {
  if (!child || !child.pid || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {}
}

function startBackend() {
  if (isCleaningUp) return;
  const env = { ...process.env, PORT: '3001' };
  if (fs.existsSync(tsxBin)) {
    backend = spawn(
      process.execPath,
      [
        tsxBin,
        'watch',
        '--exclude', './dist/**',
        '--exclude', './**/*.sqlite*',
        '--exclude', './data/**',
        '--exclude', './public/**',
        '--exclude', './tests/**',
        'src/index.ts'
      ],
      {
        cwd: backendDir,
        stdio: 'inherit',
        env
      }
    );
  } else {
    backend = spawn(npmCmd, ['run', 'dev:backend'], {
      stdio: 'inherit',
      shell: true,
      env
    });
  }
  backend.on('exit', (code, signal) => {
    if (isCleaningUp) return;
    console.warn(`⚠️ Backend process exited (code=${code}, signal=${signal}); restarting in 1s...`);
    backendRestartTimer = setTimeout(() => {
      startBackend();
    }, 1000);
  });
}

function startFrontend() {
  if (isCleaningUp) return;
  const env = { ...process.env };
  const startedAt = Date.now();
  if (fs.existsSync(viteBin)) {
    frontend = spawn(process.execPath, [viteBin], {
      cwd: frontendDir,
      stdio: 'inherit',
      env
    });
  } else {
    frontend = spawn(npmCmd, ['run', 'dev:frontend'], {
      stdio: 'inherit',
      shell: true,
      env
    });
  }
  frontend.on('exit', (code, signal) => {
    if (isCleaningUp) return;
    // Reset attempt counter if Vite ran stably for >15s
    if (Date.now() - startedAt > 15000) {
      frontendRestartAttempts = 0;
    }
    if (frontendRestartAttempts < 5) {
      frontendRestartAttempts += 1;
      console.warn(`⚠️ Frontend dev server exited (code=${code}, signal=${signal}); retrying (${frontendRestartAttempts}/5) in 1s...`);
      frontendRestartTimer = setTimeout(() => {
        startFrontend();
      }, 1000);
      return;
    }
    console.error(`❌ Frontend dev server exited repeatedly (code=${code}, signal=${signal}).`);
    cleanup(code || 1);
  });
}

// Start backend (3001) and frontend (3000) in parallel so port 3000 binds immediately;
// Vite's /api proxy waits for port 3001 and returns HTTP 425 JSON if still starting.
startBackend();
startFrontend();

async function waitForBackendReady(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (isCleaningUp) return false;
    try {
      const res = await fetch('http://127.0.0.1:3001/api/v1/health', {
        signal: AbortSignal.timeout(1000)
      });
      if (res.ok) return true;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

function cleanup(exitCode = 0) {
  if (isCleaningUp) return;
  isCleaningUp = true;
  if (backendRestartTimer) clearTimeout(backendRestartTimer);
  if (frontendRestartTimer) clearTimeout(frontendRestartTimer);
  console.log('\n🛑 Shutting down development services...');
  killChild(backend);
  killChild(frontend);
  process.exit(exitCode);
}

process.on('SIGINT', () => cleanup(0));
process.on('SIGTERM', () => cleanup(0));
process.on('exit', () => {
  killChild(backend);
  killChild(frontend);
});

waitForBackendReady().then((ready) => {
  if (ready) {
    console.log('✅ Backend API ready on http://127.0.0.1:3001 (proxied via http://127.0.0.1:3000/api)');
  } else if (!isCleaningUp) {
    console.warn('⚠️ Backend health check timed out after 30s; /api requests will wait/retry until port 3001 is ready.');
  }
});
