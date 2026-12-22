import { describe, it, expect, afterAll } from 'bun:test';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const root = resolve(import.meta.dirname, '..', '..');
const temp = mkdtempSync(join(tmpdir(), 'agent-chrome-vnc-password-'));
const nodeBin = execFileSync('which', ['node'], { encoding: 'utf8' }).trim();

afterAll(() => rmSync(temp, { recursive: true, force: true }));

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const { port } = server.address() as { port: number };
  await new Promise(resolvePromise => server.close(resolvePromise));
  return port;
}

async function waitFor(url: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function stopProcess(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>(resolvePromise => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolvePromise();
    }, 2_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

async function startFakeChrome(chromePort: number): Promise<{ chromeServer: ReturnType<typeof createServer>; chromeWs: WebSocketServer }> {
  const chromeServer = createServer((request, response) => {
    if (request.url === '/json/version') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        Browser: 'Fake Chrome',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://127.0.0.1:${chromePort}/devtools/browser/fake`,
      }));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  const chromeWs = new WebSocketServer({ noServer: true });
  chromeServer.on('upgrade', (request, socket, head) => {
    if (request.url !== '/devtools/browser/fake') {
      socket.destroy();
      return;
    }
    chromeWs.handleUpgrade(request, socket as never, head, ws => chromeWs.emit('connection', ws));
  });
  chromeWs.on('connection', ws => {
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.id !== undefined) ws.send(JSON.stringify({ id: message.id, result: {} }));
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    chromeServer.once('error', reject);
    chromeServer.listen(chromePort, '127.0.0.1', resolvePromise);
  });
  return { chromeServer, chromeWs };
}

async function startBroker(chromePort: number, brokerPort: number, extraEnv: Record<string, string> = {}): Promise<ReturnType<typeof spawn>> {
  const broker = spawn(nodeBin, [join(root, 'dist', 'bin', 'broker.js')], {
    cwd: root,
    env: {
      ...process.env,
      ACS_DATA_ROOT: temp,
      ACS_RUN: join(temp, 'run'),
      ACS_MANIFESTS: join(temp, 'run', 'manifests'),
      ACS_LOGS: join(temp, 'logs'),
      ACS_ADMIN_TOKEN_FILE: join(temp, 'admin-token'),
      ACS_CHROME_PORT: String(chromePort),
      ACS_BROKER_PORT: String(brokerPort),
      ACS_RECONNECT_GRACE_MS: '250',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitFor(`http://127.0.0.1:${brokerPort}/health`);
  return broker;
}

describe('VNC password lifecycle', () => {
  it('generates a strong 0600 password, persists it across restarts, and honors ACS_VNC_PASSWORD', async () => {
    const chromePort = await freePort();
    const { chromeServer, chromeWs } = await startFakeChrome(chromePort);
    const plainFile = join(temp, 'private', 'vnc-password.txt');
    const hashFile = join(temp, 'private', 'vnc-passwd');

    try {
      let brokerPort = await freePort();
      let started = await startBroker(chromePort, brokerPort);
      await stopProcess(started);

      expect(existsSync(plainFile)).toBe(true);
      const password = readFileSync(plainFile, 'utf8').trim();
      expect(password.length).toBeGreaterThanOrEqual(16);
      expect(/^[A-Za-z0-9_-]+$/.test(password)).toBe(true);
      expect(statSync(plainFile).mode & 0o777).toBe(0o600);
      if (existsSync(hashFile)) {
        expect(statSync(hashFile).mode & 0o777).toBe(0o600);
      }

      brokerPort = await freePort();
      started = await startBroker(chromePort, brokerPort);
      await stopProcess(started);
      expect(readFileSync(plainFile, 'utf8').trim()).toBe(password);

      brokerPort = await freePort();
      started = await startBroker(chromePort, brokerPort, { ACS_VNC_PASSWORD: 'override-test-pass' });
      await stopProcess(started);
      expect(readFileSync(plainFile, 'utf8').trim()).toBe('override-test-pass');
    } finally {
      for (const client of chromeWs.clients) client.close();
      await new Promise(resolvePromise => chromeServer.close(resolvePromise));
    }
  }, 90_000);
});
