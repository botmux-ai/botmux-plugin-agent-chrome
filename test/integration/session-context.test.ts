import { describe, it, expect, afterAll } from 'bun:test';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');
const temp = mkdtempSync(join(tmpdir(), 'agent-chrome-context-'));
const fakeMcp = join(temp, 'fake-mcp.js');
const nodeBin = execFileSync('which', ['node'], { encoding: 'utf8' }).trim();
const stableSessionId = 'botmux-session-context-test';
const bindings = new Map<string, string>();

writeFileSync(
  fakeMcp,
  `
'use strict';
const readline = require('node:readline');
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
input.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-chrome-context-test', version: '1.0.0' },
      },
    });
    return;
  }
  if (request.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        tools: [
          { name: 'list_pages', description: 'list', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
          { name: 'new_page', description: 'new', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false } },
          { name: 'click', description: 'click', inputSchema: { type: 'object', properties: { uid: { type: 'string' } }, required: ['uid'], additionalProperties: false } },
        ],
      },
    });
    return;
  }
  if (request.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ name: request.params.name, arguments: request.params.arguments || {} }) }],
      },
    });
  }
});
`,
);

afterAll(() => rmSync(temp, { recursive: true, force: true }));

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function readBody(request: { on: (ev: string, cb: (chunk?: Buffer) => void) => void; setEncoding: (e: string) => void }): Promise<any> {
  return new Promise((resolvePromise, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      try { resolvePromise(body ? JSON.parse(body) : {}); } catch (error) { reject(error); }
    });
    request.on('error', reject);
  });
}

function sendJson(response: { statusCode: number; setHeader: (k: string, v: string) => void; end: (b: string) => void }, statusCode: number, body: unknown): void {
  response.statusCode = statusCode;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}

function forwarded(result: { result: { content: Array<{ text: string }> } }): { arguments: Record<string, unknown> } {
  return JSON.parse(result.result.content[0]!.text);
}

function resultText(result: { result?: { content?: Array<{ text?: string }> } }): string {
  return (result.result?.content || []).map(item => item.text || '').join('\n');
}

interface Client {
  rpc: (method: string, params?: unknown) => Promise<any>;
  stop: () => Promise<void>;
}

function startClient(port: number, transportToken: string): Client {
  const child = spawn(join(root, 'dist', 'bin', 'mcp-launch.sh'), [], {
    cwd: root,
    env: {
      ...process.env,
      ACS_NODE_BIN: nodeBin,
      ACS_MCP_BIN: fakeMcp,
      ACS_BROKER_PORT: String(port),
      ACS_SESSION_TOKEN: transportToken,
      BOTMUX_SESSION_ID: stableSessionId,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 0;
  let stdout = '';
  let stderr = '';
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', chunk => { stderr += chunk; });
  child.stdout!.on('data', chunk => {
    stdout += chunk;
    let newline;
    while ((newline = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      pending.delete(message.id);
      waiter.resolve(message);
    }
  });
  child.on('exit', code => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP wrapper exited with ${code}: ${stderr}`));
    }
    pending.clear();
  });

  function rpc(method: string, params?: unknown): Promise<any> {
    const id = ++nextId;
    const response = new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}; stderr=${stderr}`));
      }, 10_000);
      pending.set(id, { resolve: resolvePromise, reject, timer });
    });
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return response;
  }

  async function stop(): Promise<void> {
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

  return { rpc, stop };
}

async function exerciseClient(port: number, transportToken: string): Promise<void> {
  const client = startClient(port, transportToken);
  try {
    await client.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'agent-chrome-context-test', version: '1.0.0' },
    });

    const listed = await client.rpc('tools/list', {});
    const tools = new Map<string, any>(listed.result.tools.map((tool: any) => [tool.name, tool]));
    for (const name of ['list_pages', 'new_page', 'browser_session_info', 'browser_session_set_writable']) {
      assert(tools.get(name)?.inputSchema?.required?.includes('sessionId'), `${name} must require sessionId`);
    }
    assert(!tools.get('click')?.inputSchema?.properties?.sessionId, 'non-entry Chrome tools must not expose sessionId');
    for (const name of [
      'browser_session_get_vnc_url',
      'browser_session_screenshot',
      'browser_session_activate',
      'browser_session_send_keys',
      'browser_session_click',
    ]) {
      assert(!tools.has(name), `${name} should not be exposed`);
    }
    assert(!bindings.has(transportToken), 'initialize and tools/list must not bind the transport');

    const directClick = await client.rpc('tools/call', { name: 'click', arguments: { uid: 'node-1' } });
    assert(directClick.result?.isError === true && /list_pages or new_page/.test(resultText(directClick)), 'unbound non-entry tool must fail safely');
    assert(!bindings.has(transportToken), 'rejected non-entry tool must not bind the transport');

    const missingSession = await client.rpc('tools/call', { name: 'list_pages', arguments: {} });
    assert(missingSession.result?.isError === true, 'entry tool must reject a missing sessionId');
    assert(!bindings.has(transportToken), 'entry tool without sessionId must not bind the transport');

    const wrongSession = await client.rpc('tools/call', {
      name: 'list_pages',
      arguments: { sessionId: 'another-session' },
    });
    assert(wrongSession.result?.isError === true && /does not match/.test(resultText(wrongSession)), 'trusted Botmux session mismatch must be rejected');
    assert(!bindings.has(transportToken), 'mismatched sessionId must not bind the transport');

    const newPage = await client.rpc('tools/call', {
      name: 'new_page',
      arguments: { sessionId: stableSessionId, url: 'about:blank' },
    });
    assert(bindings.get(transportToken) === stableSessionId, 'first valid entry tool must bind the transport');
    assert(forwarded(newPage).arguments.url === 'about:blank', 'new_page must preserve upstream arguments');
    assert(forwarded(newPage).arguments.sessionId === undefined, 'new_page must strip sessionId before forwarding');

    const listPages = await client.rpc('tools/call', {
      name: 'list_pages',
      arguments: { sessionId: stableSessionId },
    });
    assert(bindings.get(transportToken) === stableSessionId, 'subsequent entry tool must reuse the stable session binding');
    assert(Object.keys(forwarded(listPages).arguments).length === 0, 'sessionId must not be forwarded downstream');

    const click = await client.rpc('tools/call', { name: 'click', arguments: { uid: 'node-1' } });
    assert(forwarded(click).arguments.uid === 'node-1', 'bound non-entry tool must pass through unchanged');

    const info = await client.rpc('tools/call', {
      name: 'browser_session_info',
      arguments: { sessionId: stableSessionId },
    });
    assert(info.result?.structuredContent?.botmuxSessionId === stableSessionId, 'session info must resolve the stable session');
    assert(info.result?.structuredContent?.follow?.novncUrl === 'http://10.0.0.1:6090/vnc.html', 'session info must include the noVNC URL');
    assert(!Object.hasOwn(info.result?.structuredContent || {}, 'token'), 'session info must not expose the transport token');

    const writable = await client.rpc('tools/call', {
      name: 'browser_session_set_writable',
      arguments: { sessionId: stableSessionId, writable: true },
    });
    assert(writable.result?.structuredContent?.writable === true, 'writable control must use the stable session binding');
  } finally {
    await client.stop();
  }
}

describe('MCP stable session context and transport binding', () => {
  it('binds once per transport, enforces the Botmux session id, and strips sessionId upstream', async () => {
    const server = createServer(async (request, response) => {
      const requestUrl = new URL(request.url || '/', 'http://127.0.0.1');
      const bindMatch = requestUrl.pathname.match(/^\/s\/([^/]+)\/bind$/);
      if (request.method === 'PUT' && bindMatch) {
        const body = await readBody(request as never);
        const transportToken = decodeURIComponent(bindMatch[1]!);
        const existing = bindings.get(transportToken);
        if (existing && existing !== body.sessionId) {
          sendJson(response as never, 400, { error: 'transport_already_bound' });
          return;
        }
        bindings.set(transportToken, body.sessionId);
        sendJson(response as never, 200, { ok: true, sessionId: body.sessionId });
        return;
      }

      const manifestMatch = requestUrl.pathname.match(/^\/s\/([^/]+)\/manifest$/);
      if (manifestMatch) {
        const transportToken = decodeURIComponent(manifestMatch[1]!);
        const sessionId = bindings.get(transportToken);
        if (!sessionId) {
          sendJson(response as never, 404, { error: 'no such session' });
          return;
        }
        sendJson(response as never, 200, {
          token: transportToken,
          botmuxSessionId: sessionId,
          DISPLAY: ':77',
          pages: [],
          mode: 'follow',
          follow: { novncUrl: 'http://10.0.0.1:6090/vnc.html', viewonly: true },
          free: { enabled: false },
        });
        return;
      }

      const writableMatch = requestUrl.pathname.match(/^\/s\/([^/]+)\/viewonly$/);
      if (writableMatch) {
        const transportToken = decodeURIComponent(writableMatch[1]!);
        if (!bindings.has(transportToken)) {
          sendJson(response as never, 404, { error: 'no such session' });
          return;
        }
        sendJson(response as never, 200, {
          ok: true,
          mode: requestUrl.searchParams.get('mode') || 'follow',
          viewonly: requestUrl.searchParams.get('on') !== '0',
        });
        return;
      }

      sendJson(response as never, 404, { error: 'not_found' });
    });

    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolvePromise);
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      await exerciseClient(port, 'transport-a');
      await exerciseClient(port, 'transport-b');
      expect(bindings.get('transport-a')).toBe(stableSessionId);
      expect(bindings.get('transport-b')).toBe(stableSessionId);
    } finally {
      await new Promise(resolvePromise => server.close(resolvePromise));
    }
  }, 60_000);
});
