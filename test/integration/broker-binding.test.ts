import { describe, it, expect, afterAll } from 'bun:test';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const root = resolve(import.meta.dirname, '..', '..');
const temp = mkdtempSync(join(tmpdir(), 'agent-chrome-broker-binding-'));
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

async function waitFor(url: string, timeoutMs = 8_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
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

function expectWebSocketRejected(url: string, options?: WebSocket.ClientOptions): Promise<boolean> {
  return new Promise(resolvePromise => {
    const ws = new WebSocket(url, options);
    let opened = false;
    let settled = false;
    const finish = (rejected: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* noop */ }
      resolvePromise(rejected);
    };
    const timer = setTimeout(() => finish(!opened), 1_000);
    ws.once('open', () => { opened = true; finish(false); });
    ws.once('error', () => finish(true));
    ws.once('close', () => finish(!opened));
  });
}

describe('broker session binding and remote access control', () => {
  it('binds transports to stable sessions, preserves tokens, and rejects cross-origin CDP', async () => {
    const chromePort = await freePort();
    const brokerPort = await freePort();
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

    let stderr = '';
    const broker = spawn(nodeBin, [join(root, 'dist', 'bin', 'broker.js')], {
      cwd: root,
      env: {
        ...process.env,
        ACS_DATA_ROOT: temp,
        ACS_RUN: join(temp, 'run'),
        ACS_MANIFESTS: join(temp, 'run', 'manifests'),
        ACS_LOGS: join(temp, 'logs'),
        ACS_CHROME_PORT: String(chromePort),
        ACS_BROKER_PORT: String(brokerPort),
        ACS_RECONNECT_GRACE_MS: '250',
        ACS_ADMIN_TOKEN_FILE: join(temp, 'admin-token'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    broker.stderr!.setEncoding('utf8');
    broker.stderr!.on('data', chunk => { stderr += chunk; });

    const base = `http://127.0.0.1:${brokerPort}`;
    try {
      await waitFor(`${base}/health`);

      const bind = async (transport: string, sessionId: string) =>
        fetch(`${base}/s/${transport}/bind`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });

      const first = await bind('transport-a', 'botmux-session-a');
      expect(first.ok, await first.text()).toBe(true);
      const firstManifest = await (await fetch(`${base}/s/transport-a/manifest`)).json() as { token: string; botmuxSessionId: string };
      expect(firstManifest.token).toBe('transport-a');
      expect(firstManifest.botmuxSessionId).toBe('botmux-session-a');
      const directIdentityLookup = await fetch(`${base}/s/botmux-session-a/manifest`);
      expect(directIdentityLookup.status).toBe(404);
      expect(await expectWebSocketRejected(`ws://127.0.0.1:${brokerPort}/s/botmux-session-a/devtools/browser/direct`)).toBe(true);

      const reconnect = await bind('transport-b', 'botmux-session-a');
      expect(reconnect.ok, await reconnect.text()).toBe(true);
      const secondManifest = await (await fetch(`${base}/s/transport-b/manifest`)).json() as { token: string };
      expect(secondManifest.token).toBe('transport-a');
      const sessions = await (await fetch(`${base}/sessions`)).json() as unknown[];
      expect(sessions.length).toBe(1);

      const browserHeaders = { origin: 'http://example.test' };
      const adminToken = readFileSync(join(temp, 'admin-token'), 'utf8').trim();
      expect((await fetch(`${base}/health`, { headers: browserHeaders })).ok).toBe(true);
      expect((await fetch(`${base}/sessions`, { headers: browserHeaders })).status).toBe(401);
      expect((await fetch(`${base}/sessions?token=wrong`, { headers: browserHeaders })).status).toBe(401);
      expect((await fetch(`${base}/s/transport-a/manifest`, { headers: browserHeaders })).status).toBe(401);
      expect((await fetch(`${base}/sessions?token=${adminToken}`, { headers: browserHeaders })).ok).toBe(true);
      expect((await fetch(`${base}/s/transport-a/manifest?token=${adminToken}`, { headers: browserHeaders })).ok).toBe(true);
      expect(await expectWebSocketRejected(
        `ws://127.0.0.1:${brokerPort}/s/transport-a/devtools/browser/remote?token=${adminToken}`,
        { headers: browserHeaders },
      )).toBe(true);

      const rebound = await bind('transport-a', 'botmux-session-b');
      expect(rebound.status).toBe(400);
      const invalid = await bind('transport-invalid', '../escape');
      expect(invalid.status).toBe(400);

      await new Promise(resolvePromise => setTimeout(resolvePromise, 400));
      const expired = await fetch(`${base}/s/transport-a/manifest`);
      expect(expired.status).toBe(404);
    } catch (error) {
      throw new Error(`${(error as Error).message}; broker stderr=${stderr}`);
    } finally {
      await stopProcess(broker);
      for (const client of chromeWs.clients) client.close();
      await new Promise(resolvePromise => chromeServer.close(resolvePromise));
    }
  }, 60_000);
});
