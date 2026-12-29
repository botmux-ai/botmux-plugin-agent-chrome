import { describe, it, expect } from 'bun:test';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const rootDir = resolve(import.meta.dirname, '..', '..');
const PACKAGING_TIMEOUT_MS = 300_000;

function runCmd(
  bin: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function runCmdWithStdin(
  bin: string,
  args: string[],
  input: string,
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env ?? process.env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 60_000);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', err => {
      clearTimeout(timer);
      resolvePromise({ exitCode: 1, stdout, stderr: stderr + String(err) });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
    child.stdin?.end(input);
  });
}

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

async function startFakeChrome(port: number): Promise<{ server: ReturnType<typeof createServer>; ws: WebSocketServer }> {
  const server = createServer((request, response) => {
    if (request.url === '/json/version') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        Browser: 'Fake Chrome',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
      }));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  const ws = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/devtools/browser/fake') {
      socket.destroy();
      return;
    }
    ws.handleUpgrade(request, socket as never, head, client => ws.emit('connection', client));
  });
  ws.on('connection', client => {
    client.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.id !== undefined) client.send(JSON.stringify({ id: message.id, result: {} }));
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolvePromise);
  });
  return { server, ws };
}

const mcpInit = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pack-test', version: '1.0' } },
});
const mcpList = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

describe('Agent Chrome tarball packaging and Node + Bun compatibility', () => {
  it(
    'packs, clean-installs, loads CJS dist under Node and Bun, handshakes MCP on both runtimes, and runs the service runner process',
    async () => {
      const tmp = await fsp.mkdtemp(join(tmpdir(), 'agent-chrome-pack-'));
      try {
        const packRes = await runCmd('npm', ['pack', '--pack-destination', tmp, '--json'], { cwd: rootDir });
        expect(packRes.exitCode, `npm pack failed: ${packRes.stderr}`).toBe(0);
        const packInfo = JSON.parse(packRes.stdout) as Array<{ filename: string }>;
        const tgzName = packInfo[0]?.filename;
        expect(tgzName).toBeTruthy();
        if (!tgzName) throw new Error('npm pack emitted no filename');
        const tgzPath = join(tmp, tgzName);

        const tarList = await runCmd('tar', ['-tzf', tgzPath], { cwd: tmp });
        expect(tarList.exitCode, `tar failed: ${tarList.stderr}`).toBe(0);
        const entries = tarList.stdout.split(/\r?\n/).filter(Boolean);
        for (const expected of [
          'package/package.json',
          'package/dist/package.json',
          'package/dist/bin/acs-up.sh',
          'package/dist/bin/acs-down.sh',
          'package/dist/bin/mcp-launch.sh',
          'package/dist/bin/env.sh',
          'package/dist/bin/start-display.sh',
          'package/dist/bin/start-chrome.sh',
          'package/dist/bin/display-common.sh',
          'package/dist/bin/cleanup.sh',
          'package/dist/bin/browser-session',
          'package/dist/bin/broker.js',
          'package/dist/bin/open-session.js',
          'package/dist/cli/index.js',
          'package/dist/cli/commands.json',
          'package/dist/dashboard/index.js',
          'package/dist/mcp/index.json',
          'package/dist/mcp/server.js',
          'package/dist/novnc/viewer.js',
          'package/dist/novnc/vnc.html',
          'package/dist/novnc/LICENSE.txt',
          'package/dist/service/index.js',
          'package/dist/service/runner.js',
          'package/dist/skills/agent-chrome/SKILL.md',
          'package/dist/botmux-build/stamp',
          'package/dist/vendor/chrome-devtools-mcp/package.json',
          'package/dist/vendor/chrome-devtools-mcp/LICENSE',
          'package/dist/vendor/chrome-devtools-mcp/src/bin/chrome-devtools-mcp.js',
        ]) {
          expect(entries.includes(expected), `tarball missing ${expected}`).toBe(true);
        }
        expect(entries.some(e => e.includes('node_modules/'))).toBe(false);

        const tgzBytes = await fsp.readFile(tgzPath);
        const sri = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;
        expect(sri).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);

        const installDir = join(tmp, 'install-target');
        await fsp.mkdir(installDir, { recursive: true });
        await fsp.writeFile(join(installDir, 'package.json'), JSON.stringify({ name: 'consumer', private: true, version: '1.0.0' }));
        const inst = await runCmd(
          'npm',
          ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', tgzPath],
          { cwd: installDir, timeoutMs: PACKAGING_TIMEOUT_MS },
        );
        expect(inst.exitCode, `npm install failed: ${inst.stderr}`).toBe(0);

        const installedDir = join(installDir, 'node_modules', '@botmux-ai', 'plugin-agent-chrome');
        const isolatedDist = join(tmp, 'isolated-dist');
        await fsp.cp(join(installedDir, 'dist'), isolatedDist, { recursive: true });

        const topPkgs = await fsp.readdir(join(installDir, 'node_modules'));
        expect(topPkgs.filter(p => !p.startsWith('.'))).toEqual(['@botmux-ai']);

        // CJS contract probe under Node 22+ and Bun 1.5 (createRequire + absolute paths).
        const probeScript = (requirePath: string) => `
          const { createRequire } = require('node:module');
          const req = createRequire(${JSON.stringify(requirePath)});
          const cli = req(${JSON.stringify(join(isolatedDist, 'cli', 'index.js'))});
          const status = cli['agent-chrome:status'].run();
          if (!/Agent Chrome broker/.test(status)) process.exit(2);
          const svc = req(${JSON.stringify(join(isolatedDist, 'service', 'index.js'))});
          if (svc.mode !== 'auto') process.exit(3);
          if (svc.pm2.script !== './service/runner.js') process.exit(4);
          if (svc.pm2.killTimeoutMs !== 10000) process.exit(5);
          if (svc.pm2.watchDelayMs !== 2000) process.exit(6);
          if (svc.pm2.cwd !== undefined) process.exit(7);
          console.log('RUNTIME_OK');
        `;
        const nodeProbe = await runCmd('node', ['-e', probeScript(join(isolatedDist, 'probe.cjs'))], { cwd: tmp });
        expect(nodeProbe.exitCode, `node CJS probe failed: ${nodeProbe.stderr}`).toBe(0);
        expect(nodeProbe.stdout.includes('RUNTIME_OK')).toBe(true);

        const bunVersion = await runCmd('bun', ['--version'], { cwd: tmp });
        if (bunVersion.exitCode === 0) {
          const bunProbe = await runCmd('bun', ['-e', probeScript(join(isolatedDist, 'probe.cjs'))], { cwd: tmp });
          expect(bunProbe.exitCode, `bun CJS probe failed: ${bunProbe.stderr}`).toBe(0);
          expect(bunProbe.stdout.includes('RUNTIME_OK')).toBe(true);
        }

        // Deterministic MCP handshake with a fake downstream, under both runtimes.
        const fakeDownstream = join(tmp, 'fake-downstream.cjs');
        await fsp.writeFile(
          fakeDownstream,
          `const readline = require('node:readline');
           const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
           rl.on('line', line => {
             const m = JSON.parse(line);
             if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-chrome-devtools', version: '9.9.9' } } }) + '\\n');
             if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'fake_downstream_tool', inputSchema: { type: 'object' } }] } }) + '\\n');
           });`,
        );
        for (const bin of ['node', 'bun']) {
          const version = await runCmd(bin, ['--version'], { cwd: tmp });
          if (version.exitCode !== 0) continue;
          const hs = await runCmdWithStdin(bin, [join(isolatedDist, 'mcp', 'server.js')], `${mcpInit}\n${mcpList}\n`, {
            cwd: tmp,
            env: { ...process.env, ACS_MCP_BIN: fakeDownstream, ACS_BROKER_PORT: String(await freePort()) },
          });
          expect(hs.exitCode, `${bin} MCP handshake failed: ${hs.stderr}`).toBe(0);
          const lines = hs.stdout.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
          const init = lines.find((m: { id?: number }) => m.id === 1);
          const list = lines.find((m: { id?: number }) => m.id === 2);
          expect(init?.result?.serverInfo?.name).toBe('fake-chrome-devtools');
          const names = (list?.result?.tools || []).map((t: { name: string }) => t.name);
          expect(names).toContain('fake_downstream_tool');
          expect(names).toContain('browser_session_info');
          expect(names).toContain('browser_session_set_writable');
        }

        // Real vendored chrome-devtools-mcp through the composite, under Node (relocation proof).
        const realHs = await runCmdWithStdin(
          'node',
          [join(isolatedDist, 'mcp', 'server.js'), '--no-usage-statistics'],
          `${mcpInit}\n${mcpList}\n`,
          { cwd: tmp, timeoutMs: 90_000 },
        );
        expect(realHs.exitCode, `real vendor MCP handshake failed: ${realHs.stderr}`).toBe(0);
        const realLines = realHs.stdout.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
        const realInit = realLines.find((m: { id?: number }) => m.id === 1);
        const realList = realLines.find((m: { id?: number }) => m.id === 2);
        expect(realInit?.result?.serverInfo?.name).toBe('chrome_devtools');
        const realNames = (realList?.result?.tools || []).map((t: { name: string }) => t.name);
        expect(realNames.length).toBeGreaterThan(5);
        expect(realNames).toContain('browser_session_info');

        // Real service/runner.js Node process smoke: stub only the display/Chrome
        // preparation shell entrypoints (environment-specific layer), keep the
        // real bundled broker + fake Chrome, and assert health + clean SIGTERM.
        const runnerDist = join(tmp, 'runner-dist');
        await fsp.cp(isolatedDist, runnerDist, { recursive: true });
        const stubUp = '#!/usr/bin/env bash\nexit 0\n';
        await fsp.writeFile(join(runnerDist, 'bin', 'acs-up.sh'), stubUp, { mode: 0o755 });
        await fsp.writeFile(join(runnerDist, 'bin', 'acs-down.sh'), stubUp, { mode: 0o755 });

        const chromePort = await freePort();
        const brokerPort = await freePort();
        const fakeChrome = await startFakeChrome(chromePort);
        const home = join(tmp, 'runner-home');
        await fsp.mkdir(home, { recursive: true });

        const runner = spawn('node', [join(runnerDist, 'service', 'runner.js')], {
          cwd: runnerDist,
          env: {
            ...process.env,
            HOME: home,
            ACS_ROOT: runnerDist,
            ACS_BROKER_PORT: String(brokerPort),
            ACS_CHROME_PORT: String(chromePort),
            ACS_DATA_ROOT: join(home, 'data'),
            ACS_RUN: join(home, 'run'),
            ACS_MANIFESTS: join(home, 'run', 'manifests'),
            ACS_LOGS: join(home, 'logs'),
            ACS_TMP: join(home, 'tmp'),
            ACS_ADMIN_TOKEN_FILE: join(home, 'admin-token'),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let runnerOut = '';
        let runnerErr = '';
        runner.stdout?.on('data', c => { runnerOut += String(c); });
        runner.stderr?.on('data', c => { runnerErr += String(c); });

        try {
          const healthy = await new Promise<{ serviceInstanceId?: string }>((resolvePromise, reject) => {
            const deadline = Date.now() + 45_000;
            const tick = async () => {
              try {
                const res = await fetch(`http://127.0.0.1:${brokerPort}/health`);
                if (res.ok) {
                  resolvePromise(await res.json() as { serviceInstanceId?: string });
                  return;
                }
              } catch { /* not up */ }
              if (runner.exitCode !== null) {
                reject(new Error(`runner exited early code=${runner.exitCode} err=${runnerErr} out=${runnerOut}`));
                return;
              }
              if (Date.now() > deadline) {
                reject(new Error(`runner health timeout. out=${runnerOut} err=${runnerErr}`));
                return;
              }
              setTimeout(tick, 200);
            };
            void tick();
          });
          expect(healthy.serviceInstanceId).toBeTruthy();
          // The runner emits "managed child ready" only after its OWN health poll
          // resolves (service/runner.js), which can land a moment after this test's
          // direct /health probe succeeds. Poll for the marker instead of asserting
          // it synchronously to avoid an ordering race on slower CI runners.
          await new Promise<void>((resolvePromise, reject) => {
            const markerDeadline = Date.now() + 15_000;
            const tickMarker = () => {
              if (runnerOut.includes('managed child ready')) {
                resolvePromise();
                return;
              }
              if (runner.exitCode !== null) {
                reject(new Error(`runner exited before ready marker: code=${runner.exitCode} err=${runnerErr}`));
                return;
              }
              if (Date.now() > markerDeadline) {
                reject(new Error(`ready marker timeout. out=${runnerOut} err=${runnerErr}`));
                return;
              }
              setTimeout(tickMarker, 100);
            };
            tickMarker();
          });
        } finally {
          const code = await new Promise<number | null>(resolvePromise => {
            const timer = setTimeout(() => runner.kill('SIGKILL'), 15_000);
            runner.on('close', c => { clearTimeout(timer); resolvePromise(c); });
            runner.kill('SIGTERM');
          });
          expect(code, `runner should exit 0 on SIGTERM, got ${code}; stderr=${runnerErr}`).toBe(0);
          for (const client of fakeChrome.ws.clients) client.close();
          await new Promise(resolvePromise => fakeChrome.server.close(resolvePromise));
        }
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    },
    PACKAGING_TIMEOUT_MS,
  );

  it('defines Bun 1.5 CI and OIDC Trusted Publishing without internal registry leaks', async () => {
    const ciYml = await fsp.readFile(join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ciYml.includes('oven-sh/setup-bun@v2')).toBe(true);
    expect(ciYml.includes('bun-version: 1.5.0')).toBe(true);
    expect(ciYml.includes('bun install --frozen-lockfile')).toBe(true);
    expect(ciYml.includes('bun run test')).toBe(true);
    expect(ciYml.includes('node-version: 22')).toBe(true);

    const publishYml = await fsp.readFile(join(rootDir, '.github', 'workflows', 'publish.yml'), 'utf8');
    expect(publishYml).toMatch(/tags:\s*\n\s*-\s*['"]v\*['"]/);
    expect(publishYml).toMatch(/id-token:\s*write/);
    expect(publishYml.includes('npm publish --access public --provenance')).toBe(true);
    expect(publishYml.includes('bun-version: 1.5.0')).toBe(true);
    expect(publishYml.includes('bun install --frozen-lockfile')).toBe(true);
    expect(publishYml).not.toContain('bnpm.byted.org');

    const lock = await fsp.readFile(join(rootDir, 'bun.lock'), 'utf8');
    expect(lock.includes('bnpm.byted.org')).toBe(false);
    expect(lock.includes('byted.org')).toBe(false);
    const pkg = JSON.parse(await fsp.readFile(join(rootDir, 'package.json'), 'utf8')) as {
      publishConfig?: { registry?: string };
    };
    expect(pkg.publishConfig?.registry).toBe('https://registry.npmjs.org/');
  });
});
