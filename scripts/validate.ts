#!/usr/bin/env bun
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtimeRoot = join(rootDir, 'dist');

function fail(message: string): never {
  throw new Error(message);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

function assertNoSymlinks(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) fail(`plugin dist must not contain symlinks: ${path}`);
  if (!stat.isDirectory()) return;
  for (const name of readdirSync(path)) assertNoSymlinks(join(path, name));
}

const pkg = readJson(join(rootDir, 'package.json')) as {
  name?: string;
  keywords?: string[];
  botmux?: { id?: string; service?: { mode?: string } };
  files?: string[];
  publishConfig?: { registry?: string; access?: string };
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, string>;
  packageManager?: string;
  scripts?: Record<string, string>;
};
if (pkg.name !== '@botmux-ai/plugin-agent-chrome') fail('invalid package name');
if (!pkg.keywords?.includes('botmux-plugin')) fail('missing botmux-plugin keyword');
if (pkg.botmux?.id !== 'agent-chrome') fail('invalid botmux id');
if (pkg.botmux?.service?.mode !== 'auto') fail('agent-chrome service should start automatically with botmux');
if (pkg.files?.length !== 1 || pkg.files[0] !== 'dist/') fail('package files must publish only dist/');
if (pkg.publishConfig?.registry !== 'https://registry.npmjs.org/' || pkg.publishConfig?.access !== 'public') {
  fail('agent-chrome must publish publicly to npmjs');
}
if (Object.keys(pkg.dependencies ?? {}).length !== 0) fail('runtime dependencies must be bundled into dist/');
if (pkg.devDependencies?.['chrome-devtools-mcp'] !== '1.5.0') fail('chrome-devtools-mcp build input must stay pinned');
if (pkg.devDependencies?.['@novnc/novnc'] !== '1.7.0') fail('noVNC build input must stay pinned');
if (!pkg.devDependencies?.react) fail('React is required to build the plugin dashboard component');
// Phase 3: the build is Bun.build() (scripts/build.ts), not esbuild.
if (pkg.packageManager !== 'bun@1.5.0') fail('packageManager must be pinned to bun@1.5.0');
if (pkg.scripts?.build !== 'bun run scripts/build.ts') fail('build script must run the Bun.build TypeScript entry');

// bun.lock must exist and reference only the public npm registry.
const lockPath = join(rootDir, 'bun.lock');
if (!existsSync(lockPath)) fail('bun.lock must be committed');
const lockText = readFileSync(lockPath, 'utf-8');
for (const match of lockText.matchAll(/"(https?:\/\/[^"]+)"/g)) {
  if (!match[1]!.startsWith('https://registry.npmjs.org/')) {
    fail(`bun.lock must only reference https://registry.npmjs.org/, got: ${match[1]}`);
  }
}
if (/bnpm\.byted\.org|byted\.org/.test(lockText)) fail('bun.lock must not contain internal domains');

for (const required of [
  'dist/package.json',
  'dist/bin/acs-up.sh',
  'dist/bin/acs-down.sh',
  'dist/bin/mcp-launch.sh',
  'dist/bin/env.sh',
  'dist/bin/start-display.sh',
  'dist/bin/start-chrome.sh',
  'dist/bin/display-common.sh',
  'dist/bin/cleanup.sh',
  'dist/bin/broker.js',
  'dist/cli/index.js',
  'dist/cli/commands.json',
  'dist/dashboard/index.js',
  'dist/mcp/index.json',
  'dist/mcp/server.js',
  'dist/novnc/LICENSE.txt',
  'dist/novnc/viewer.js',
  'dist/novnc/vnc.html',
  'dist/service/index.js',
  'dist/service/runner.js',
  'dist/skills/agent-chrome/SKILL.md',
  'dist/botmux-build/stamp',
  'dist/vendor/chrome-devtools-mcp/package.json',
  'dist/vendor/chrome-devtools-mcp/LICENSE',
  'dist/vendor/chrome-devtools-mcp/src/bin/chrome-devtools-mcp.js',
]) {
  if (!existsSync(join(rootDir, required))) fail(`missing required runtime file: ${required}`);
}
assertNoSymlinks(runtimeRoot);

// CJS bundles must be relocatable: Bun must not bake the build machine's
// absolute source directory into __dirname (the build rewrites those shims to
// path.dirname(__filename)). The installed tarball is unpacked elsewhere.
for (const rel of [
  'dist/cli/index.js',
  'dist/service/index.js',
  'dist/service/runner.js',
  'dist/mcp/server.js',
  'dist/bin/broker.js',
  'dist/bin/open-session.js',
]) {
  const code = readFileSync(join(rootDir, rel), 'utf-8');
  if (code.includes(rootDir)) fail(`${rel} must not embed the build-time absolute path ${rootDir}`);
}

// Executable bits must survive the copy/bundle for the operator shell entries.
for (const execRel of [
  'dist/bin/acs-up.sh',
  'dist/bin/acs-down.sh',
  'dist/bin/mcp-launch.sh',
  'dist/bin/env.sh',
  'dist/bin/start-display.sh',
  'dist/bin/start-chrome.sh',
  'dist/bin/display-common.sh',
  'dist/bin/cleanup.sh',
  'dist/bin/browser-session',
]) {
  const mode = lstatSync(join(rootDir, execRel)).mode & 0o111;
  if (mode === 0) fail(`${execRel} must remain executable (0755)`);
}

const runtimePackage = readJson(join(runtimeRoot, 'package.json')) as { type?: string };
if (runtimePackage.type !== 'commonjs') fail('dist/package.json must declare the bundled Node runtime as commonjs');

const mcp = readJson(join(runtimeRoot, 'mcp/index.json')) as { name?: unknown; transport?: string; command?: unknown[] };
if (mcp.name !== undefined || mcp.transport !== 'stdio') fail('invalid single MCP config');
if (!Array.isArray(mcp.command) || mcp.command.length !== 1 || mcp.command[0] !== './bin/mcp-launch.sh') {
  fail('invalid MCP command');
}
const mcpLauncher = readFileSync(join(runtimeRoot, 'bin/mcp-launch.sh'), 'utf-8');
if (!mcpLauncher.includes('mcp/server.js')) fail('MCP launcher must use the composite MCP server');
if (mcpLauncher.includes('node_modules/.bin/chrome-devtools-mcp')) fail('MCP launcher must not depend on node_modules');
if (!mcpLauncher.includes('ACS_NODE_BIN')) fail('MCP launcher must support an explicit Node.js runtime');
if (!mcpLauncher.includes('Node.js >=20.19.0')) fail('MCP launcher must enforce the MCP Node.js requirement');
const mcpServer = readFileSync(join(runtimeRoot, 'mcp/server.js'), 'utf-8');
if (!mcpServer.includes('"vendor"') || !mcpServer.includes('"chrome-devtools-mcp"')) {
  fail('composite MCP server must proxy the bundled Chrome DevTools MCP');
}
for (const tool of ['browser_session_info', 'browser_session_set_writable']) {
  if (!mcpServer.includes(tool)) fail(`composite MCP server is missing ${tool}`);
}
for (const removedTool of [
  'browser_session_get_vnc_url',
  'browser_session_screenshot',
  'browser_session_activate',
  'browser_session_send_keys',
  'browser_session_click',
]) {
  if (mcpServer.includes(removedTool)) fail(`composite MCP server still exposes removed tool ${removedTool}`);
}
for (const marker of ['list_pages', 'new_page', 'sessionId', '/bind', 'No active Agent Chrome page']) {
  if (!mcpServer.includes(marker)) fail(`composite MCP server is missing session binding marker: ${marker}`);
}

const broker = readFileSync(join(runtimeRoot, 'bin/broker.js'), 'utf-8');
for (const marker of ['.agent-chrome', 'websockify exited with', 'transportBindings', 'reconnectGraceMs', 'serviceInstanceId']) {
  if (!broker.includes(marker)) fail(`broker is missing runtime lifecycle marker: ${marker}`);
}
if (broker.includes('-nocursorshape')) {
  fail('x11vnc must send CursorShape updates so the browser can render a low-latency cursor');
}
if (broker.includes('process.chdir(') || broker.includes('cwd: CFG.runtimeDir')) {
  fail('broker and VNC subprocesses must keep the plugin runtime working directory');
}
const runtimeEnv = readFileSync(join(runtimeRoot, 'bin/env.sh'), 'utf-8');
if (!runtimeEnv.includes('/.agent-chrome')) fail('runtime data must default to ~/.agent-chrome');
if (!runtimeEnv.includes('$ACS_ROOT/novnc')) fail('runtime must serve the bundled noVNC viewer');
const stackLauncher = readFileSync(join(runtimeRoot, 'bin/acs-up.sh'), 'utf-8');
if (stackLauncher.includes('cd "$ACS_RUN"')) fail('stack launcher must not migrate process cwd into the data directory');
if (!stackLauncher.includes('--prepare-only')) fail('stack launcher must let the service runner prepare Chrome without detaching the broker');
const serviceRunner = readFileSync(join(runtimeRoot, 'service/runner.js'), 'utf-8');
for (const marker of ['ACS_SERVICE_INSTANCE_ID', 'ACS_NOVNC_WEB', 'managed child ready', 'replacing existing listener', 'cleanPreviousBuilds']) {
  if (!serviceRunner.includes(marker)) fail(`service runner is missing broker ownership marker: ${marker}`);
}
for (const marker of [
  'start-failure-state.json',
  'consecutiveFailures',
  'ACS_BACKOFF_SCHEDULE_MS',
  'ACS_HEALTHY_RESET_MS',
  'cleanup.sh',
  'interruptibleSleep',
]) {
  if (!serviceRunner.includes(marker)) fail(`service runner is missing crash-loop resilience marker: ${marker}`);
}

// Display probing must verify the real socket + lock PID instead of trusting
// that a socket path exists.
const displayCommon = readFileSync(join(runtimeRoot, 'bin/display-common.sh'), 'utf-8');
for (const marker of [
  'acs_reclaim_stale_display',
  'acs_pid_is_xserver',
  'acs_socket_connectable',
  '/tmp/.X11-unix',
  'acs_x_lock_path',
]) {
  if (!displayCommon.includes(marker)) fail(`display-common.sh is missing liveness marker: ${marker}`);
}
const chromeLauncher = readFileSync(join(runtimeRoot, 'bin/start-chrome.sh'), 'utf-8');
for (const marker of [
  '--disable-crash-reporter',
  '--disable-breakpad',
  '--disable-component-update',
  '--disable-background-networking',
  '--disk-cache-size',
  '--media-cache-size',
  'CHROME_PID',
  'kill -0',
  'cleanup.sh',
]) {
  if (!chromeLauncher.includes(marker)) fail(`start-chrome.sh is missing hardening marker: ${marker}`);
}
const cleanupScript = readFileSync(join(runtimeRoot, 'bin/cleanup.sh'), 'utf-8');
for (const marker of ['BrowserMetrics', 'Crashpad', 'Code Cache', 'Cookies', 'IndexedDB', 'Local Storage']) {
  if (!cleanupScript.includes(marker)) fail(`cleanup.sh is missing disk-hygiene marker: ${marker}`);
}

// Public MIT hygiene: runtime scripts must not embed machine-local paths or
// internal identifiers from the development environment.
for (const rel of [
  'bin/env.sh',
  'bin/start-display.sh',
  'bin/start-chrome.sh',
  'bin/display-common.sh',
  'bin/cleanup.sh',
  'bin/acs-up.sh',
  'bin/acs-down.sh',
  'service/runner.js',
]) {
  const code = readFileSync(join(runtimeRoot, rel), 'utf-8');
  if (code.includes('/data00/') || /byted\.org|bytedance/i.test(code)) {
    fail(`${rel} must not embed internal paths or identifiers`);
  }
}

const commandIndex = readJson(join(runtimeRoot, 'cli/commands.json')) as { commands?: Array<{ name: string }> };
if (!commandIndex.commands?.some(command => command.name === 'agent-chrome:status')) fail('missing CLI command');

const dashboard = readFileSync(join(runtimeRoot, 'dashboard/index.js'), 'utf-8');
for (const marker of ['ac-session-list', 'view-mode', '/api/sessions', 'free-target', 'novncUrl']) {
  if (!dashboard.includes(marker)) fail(`dashboard is missing ${marker}`);
}
const viewer = readFileSync(join(runtimeRoot, 'novnc/viewer.js'), 'utf-8');
for (const marker of ['scaleViewport', 'ResizeObserver', 'cursorDisplayScale', 'websockify']) {
  if (!viewer.includes(marker)) fail(`bundled noVNC viewer is missing ${marker}`);
}

// Do NOT import/execute the browser-target dashboard bundle in this Bun process
// (it is a browser bundle); its runtime behavior is covered by the bun:test
// dashboard-copy test and the Node packaging probe.

const cleanRoot = mkdtempSync(join(tmpdir(), 'agent-chrome-dist-'));
try {
  cpSync(runtimeRoot, cleanRoot, { recursive: true });
  const cleanRequire = createRequire(join(cleanRoot, 'validate.cjs'));
  const handlers = cleanRequire(join(cleanRoot, 'cli', 'index.js')) as Record<string, unknown>;
  if (typeof (handlers?.['agent-chrome:status'] as { run?: unknown })?.run !== 'function') {
    fail('clean dist CLI bundle is not loadable');
  }
  const service = cleanRequire(join(cleanRoot, 'service', 'index.js')) as {
    mode?: string;
    pm2?: { script?: string; cwd?: unknown; killTimeoutMs?: number; watchDelayMs?: number };
  };
  if (service?.mode !== 'auto') fail('clean dist service should use auto mode');
  if (service?.pm2?.script !== './service/runner.js') fail('clean dist service bundle is not loadable');
  if (service?.pm2?.cwd !== undefined) fail('service cwd must remain the plugin runtime directory managed by Botmux');
  if (service?.pm2?.killTimeoutMs !== 10_000) fail('service must allow the managed broker to stop gracefully');
  if (service?.pm2?.watchDelayMs !== 2_000) fail('linked development must wait for an atomic build before restart');

  // The vendored chrome-devtools-mcp is a Node ESM package; probe it with node
  // explicitly (the host runtime) rather than the Bun process executing validate.
  const vendoredMcp = spawnSync('node', [
    join(cleanRoot, 'vendor', 'chrome-devtools-mcp', 'src', 'bin', 'chrome-devtools-mcp.js'),
    '--version',
  ], {
    cwd: cleanRoot,
    encoding: 'utf-8',
    timeout: 15_000,
  });
  if (vendoredMcp.status !== 0 || !String(vendoredMcp.stdout).includes('1.5.0')) {
    fail(`vendored chrome-devtools-mcp is not self-contained: ${vendoredMcp.stderr || vendoredMcp.stdout}`);
  }
} finally {
  rmSync(cleanRoot, { recursive: true, force: true });
}

console.log('agent-chrome plugin validation passed');
