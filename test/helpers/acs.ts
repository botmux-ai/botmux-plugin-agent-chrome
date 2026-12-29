import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const repoRoot = resolve(import.meta.dirname, '..', '..');
export const distBin = join(repoRoot, 'dist', 'bin');

export interface TempLayout {
  root: string;
  data: string;
  profile: string;
  logs: string;
  tmp: string;
  run: string;
  x11Dir: string;
  lockDir: string;
  binDir: string;
}

export function makeTempLayout(prefix = 'agent-chrome-test-'): TempLayout {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const layout: TempLayout = {
    root,
    data: join(root, 'data'),
    profile: join(root, 'data', 'profile'),
    logs: join(root, 'logs'),
    tmp: join(root, 'tmp'),
    run: join(root, 'run'),
    x11Dir: join(root, 'x11-unix'),
    lockDir: join(root, 'locks'),
    binDir: join(root, 'bin'),
  };
  for (const dir of [
    layout.data,
    layout.profile,
    layout.logs,
    layout.tmp,
    layout.run,
    layout.x11Dir,
    layout.lockDir,
    layout.binDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  return layout;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export function runBash(
  scriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const start = Date.now();
    const child = spawn('bash', [scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timeout running ${scriptPath}; stdout=${stdout}; stderr=${stderr}`));
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('exit', code => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, durationMs: Date.now() - start });
    });
  });
}

const MOCK_XVFB_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const display = process.argv[2] || ':77';
const dnum = display.replace(':', '');
const mode = process.env.ACS_TEST_XVFB_MODE || 'listen';
const lockPath = path.join(process.env.ACS_X11_LOCK_DIR, '.X' + dnum + '-lock');
const socketPath = path.join(process.env.ACS_X11_UNIX_DIR, 'X' + dnum);
if (mode === 'exit') {
  console.error('mock Xvfb intentional early failure');
  process.exit(1);
}
fs.writeFileSync(lockPath, String(process.pid) + '\\n');
const invocations = process.env.ACS_TEST_XVFB_INVOCATIONS;
if (invocations) fs.appendFileSync(invocations, 'start pid=' + process.pid + ' mode=' + mode + '\\n');
if (mode === 'nosocket') {
  setInterval(() => {}, 1000);
} else if (mode === 'delayed') {
  // Lock is written immediately, but the socket appears later to simulate an
  // X server still starting up when recovery runs.
  setTimeout(() => {
    try { fs.unlinkSync(socketPath); } catch {}
    const server = net.createServer(socket => { socket.destroy(); });
    server.listen(socketPath, () => {});
  }, 400);
  setInterval(() => {}, 1000);
} else {
  try { fs.unlinkSync(socketPath); } catch {}
  const server = net.createServer(socket => { socket.destroy(); });
  server.listen(socketPath, () => {});
  setInterval(() => {}, 1000);
}
`;

export interface MockXvfb {
  binPath: string;
  child: ChildProcess | null;
  launch(mode?: 'listen' | 'nosocket' | 'exit' | 'delayed'): Promise<number>;
  stop(): void;
}

export function installMockXvfb(layout: TempLayout): MockXvfb {
  const binPath = join(layout.binDir, 'Xvfb');
  writeFileSync(binPath, MOCK_XVFB_SOURCE, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  const invocations = join(layout.root, 'xvfb-invocations.log');
  const mock: MockXvfb = {
    binPath,
    child: null,
    launch(mode: 'listen' | 'nosocket' | 'exit' | 'delayed' = 'listen'): Promise<number> {
      return new Promise((resolvePromise, reject) => {
        mock.child = spawn(binPath, [':77'], {
          env: {
            ...process.env,
            ACS_X11_UNIX_DIR: layout.x11Dir,
            ACS_X11_LOCK_DIR: layout.lockDir,
            ACS_TEST_XVFB_MODE: mode,
            ACS_TEST_XVFB_INVOCATIONS: invocations,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const child = mock.child;
        child.stdout?.on('data', () => {});
        child.stderr?.on('data', () => {});
        child.on('error', reject);
        if (mode === 'exit') {
          child.on('exit', code => resolvePromise(code ?? 1));
          return;
        }
        // Wait for the socket/lock to appear.
        const deadline = Date.now() + 5_000;
        const tick = () => {
          const socketReady = mode === 'nosocket'
            ? true
            : existsSync(join(layout.x11Dir, 'X77'));
          const lockReady = existsSync(join(layout.lockDir, '.X77-lock'));
          if (socketReady && lockReady) {
            resolvePromise(child.pid ?? -1);
            return;
          }
          if (child.exitCode !== null) {
            reject(new Error(`mock Xvfb exited early code=${child.exitCode}`));
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error('mock Xvfb did not become ready'));
            return;
          }
          setTimeout(tick, 20);
        };
        tick();
      });
    },
    stop(): void {
      if (mock.child && mock.child.exitCode === null) {
        mock.child.kill('SIGKILL');
        mock.child = null;
      }
    },
  };
  return mock;
}

export function readInvocations(layout: TempLayout): string[] {
  try {
    const text = require('node:fs').readFileSync(join(layout.root, 'xvfb-invocations.log'), 'utf8');
    return text.trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

// Build a mock Chrome executable that records argv and either exits at once
// or serves /json/version on the requested debugging port.
export function installMockChrome(
  layout: TempLayout,
  options: { mode: 'exit' | 'serve'; logMarker?: string } = { mode: 'exit' },
): { binPath: string; argsFile: string; pidFile: string } {
  const binPath = join(layout.binDir, 'chrome');
  const argsFile = join(layout.root, 'chrome-args.json');
  const pidFile = join(layout.root, 'chrome.pid');
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const mode = process.env.ACS_TEST_CHROME_MODE || ${JSON.stringify(options.mode)};
if (mode === 'exit') {
  console.error(${JSON.stringify(options.logMarker ?? 'mock chrome immediate failure')});
  process.exit(1);
}
const portArg = args.find(a => a.startsWith('--remote-debugging-port='));
const port = Number(portArg.split('=')[1]);
const server = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ Browser: 'MockChrome', 'Protocol-Version': '1.3' }));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1');
setInterval(() => {}, 1000);
`;
  writeFileSync(binPath, source, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return { binPath, argsFile, pidFile };
}

export async function freePort(): Promise<number> {
  const { createServer } = await import('node:net');
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('no port'));
        return;
      }
      const port = address.port;
      server.close(() => resolvePromise(port));
    });
  });
}
