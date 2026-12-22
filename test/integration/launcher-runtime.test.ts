import { describe, it, expect, afterAll } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..', '..');
const temp = mkdtempSync(join(tmpdir(), 'agent-chrome-launcher-'));
const fakeMcp = join(temp, 'fake-mcp.js');
const nodeBin = execFileSync('which', ['node'], { encoding: 'utf8' }).trim();

writeFileSync(
  fakeMcp,
  `#!/usr/bin/env node
const readline = require('node:readline');
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-chrome-launcher-smoke', version: '1.0.0' }
      }
    }) + '\\n');
  } else if (request.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: { tools: [{ name: 'fake_chrome_tool', description: 'fake', inputSchema: { type: 'object' } }] }
    }) + '\\n');
  }
});
`,
);
chmodSync(fakeMcp, 0o755);

afterAll(() => rmSync(temp, { recursive: true, force: true }));

function runLauncher(extraEnv: Record<string, string>, sendInitialize: boolean): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(join(root, 'dist', 'bin', 'mcp-launch.sh'), [], {
      cwd: root,
      env: {
        ...process.env,
        ACS_ROOT: temp,
        ACS_DATA_ROOT: temp,
        ACS_RUN: join(temp, 'run'),
        ACS_MCP_BIN: fakeMcp,
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`launcher timeout: ${stderr}`));
    }, 20_000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let requestedTools = false;
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (sendInitialize && !requestedTools && stdout.includes('agent-chrome-launcher-smoke')) {
        requestedTools = true;
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
      }
      if (sendInitialize && stdout.includes('fake_chrome_tool') && stdout.includes('browser_session_info')) {
        child.kill('SIGTERM');
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });

    if (sendInitialize) {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agent-chrome-test', version: '1.0.0' } },
        })}\n`,
      );
    } else {
      child.stdin.end();
    }
  });
}

describe('MCP launcher runtime selection and composite merge', () => {
  it('handshakes with a supported Node and merges downstream + session tools', async () => {
    const major = Number(process.versions.node.split('.')[0]);
    expect(major).toBeGreaterThanOrEqual(20);
    const handshake = await runLauncher({ ACS_NODE_BIN: nodeBin }, true);
    expect(handshake.stdout.includes('agent-chrome-launcher-smoke'), handshake.stderr || handshake.stdout).toBe(true);
    expect(
      handshake.stdout.includes('fake_chrome_tool') && handshake.stdout.includes('browser_session_info'),
      handshake.stderr || handshake.stdout,
    ).toBe(true);
  }, 30_000);

  it('rejects an incompatible Node runtime with exit 127 and the requirement message', async () => {
    const incompatible = await runLauncher({ ACS_NODE_BIN: '/usr/bin/false' }, false);
    expect(incompatible.code).toBe(127);
    expect(incompatible.stderr.includes('Node.js >=20.19.0')).toBe(true);
  }, 30_000);
});
