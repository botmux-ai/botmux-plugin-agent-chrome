#!/usr/bin/env bun
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const finalOutputRoot = join(repoRoot, 'dist');
const outputRoot = join(repoRoot, `.dist-next-${process.pid}-${Date.now()}`);
const novncRoot = dirname(dirname(require.resolve('@novnc/novnc')));
const buildWatchDirName = 'botmux-build';

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

function preserveMode(source: string, target: string): void {
  try {
    chmodSync(target, modeOf(source));
  } catch {
    // best-effort; the content is what matters for `node <file>` invocations
  }
}

function assertNoSymlinks(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`plugin build does not allow symlinks: ${path}`);
  if (!stat.isDirectory()) return;
  for (const name of readdirSync(path)) assertNoSymlinks(join(path, name));
}

/**
 * P1 guard from the Phase 1/2 review: never swap through a symlinked dist root
 * or a symlinked top-level entry (e.g. dist/botmux-build pointing outside).
 */
function assertDistSwapSafe(): void {
  if (!existsSync(finalOutputRoot)) return;
  if (lstatSync(finalOutputRoot).isSymbolicLink()) {
    throw new Error(`Refusing to swap through a symbolic-link dist directory: ${finalOutputRoot}`);
  }
  for (const name of readdirSync(finalOutputRoot)) {
    const full = join(finalOutputRoot, name);
    if (lstatSync(full).isSymbolicLink()) {
      throw new Error(`Refusing to swap through symbolic-link dist entry: ${full}`);
    }
  }
}

function copyFile(source: string, target: string): void {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`plugin build does not allow symlinks in source: ${source}`);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, { preserveTimestamps: true });
  // cpSync does not guarantee the source exec bits; restore them explicitly so
  // shell helpers and operator scripts stay 0755 in dist/.
  chmodSync(target, stat.mode & 0o777);
}

function copyTree(source: string, target: string): void {
  if (!existsSync(source)) return;
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`plugin build does not allow symlinks in source tree: ${source}`);
  if (stat.isFile()) {
    copyFile(source, target);
    return;
  }
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) copyTree(join(source, name), join(target, name));
}

interface BundleOptions {
  target: 'node' | 'browser';
  format: 'cjs' | 'esm';
  plugins?: Bun.BunPlugin[];
}

// Bun.build's `alias` did not reliably rewrite the scoped bare specifier
// '@botmux/novnc-cursor' in 1.5.0; an explicit onResolve plugin is deterministic.
function cursorAliasPlugin(cursorPath: string): Bun.BunPlugin {
  return {
    name: 'agent-chrome-novnc-cursor-alias',
    setup(build) {
      build.onResolve({ filter: /^@botmux\/novnc-cursor$/ }, () => ({ path: cursorPath }));
    },
  };
}

async function bundle(source: string, target: string, opts: BundleOptions): Promise<void> {
  mkdirSync(dirname(target), { recursive: true });
  const result = await Bun.build({
    entrypoints: [source],
    target: opts.target,
    format: opts.format,
    plugins: opts.plugins,
    // ws optionally loads native accelerators; keep them resolvable-at-runtime
    // like the previous esbuild `packages: 'bundle'` setup.
    external: ['bufferutil', 'utf-8-validate'],
  });
  if (!result.success) {
    const logs = result.logs.map(log => `${log.level}: ${log.message}`).join('\n');
    throw new Error(`Bun.build failed for ${source}\n${logs}`);
  }
  const output = result.outputs[0];
  if (!output) throw new Error(`Bun.build produced no output for ${source}`);
  let code = await output.text();
  if (opts.format === 'cjs') {
    // Bun statically bakes the entry's SOURCE directory into a top-level
    // `var __dirname = "<abs source dir>"` shim for CJS bundles. That path does
    // not exist on a consumer machine after the tarball is installed, so restore
    // runtime-correct semantics derived from the actual output file (matches
    // esbuild's behaviour of resolving __dirname to the bundle's directory).
    code = code.replace(
      /var __dirname = (?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*');/g,
      'var __dirname = require("node:path").dirname(__filename);',
    );
  }
  // BuildArtifact extends Blob in Bun 1.5 — write the artifact explicitly.
  await Bun.write(target, code);
  // Match the source entry's executable bit (bin/broker.js etc. are 0755 in git).
  preserveMode(source, target);
}

const bundleNodeCjs = (source: string, target: string): Promise<void> =>
  bundle(source, target, { target: 'node', format: 'cjs' });

const bundleBrowserEsm = (source: string, target: string, plugins?: Bun.BunPlugin[]): Promise<void> =>
  bundle(source, target, { target: 'browser', format: 'esm', plugins });

async function generateCliIndex(): Promise<void> {
  const commandsModule = await import(pathToFileURL(join(repoRoot, 'cli', 'index.js')).href);
  const handlers = commandsModule.default ?? commandsModule;
  const entries = Object.entries(handlers).map(([name, handler]) => {
    if (!/^[a-z][a-z0-9._:-]{0,63}$/.test(name)) throw new Error(`invalid command name: ${name}`);
    if (typeof handler !== 'function' && typeof (handler as { run?: unknown })?.run !== 'function') {
      throw new Error(`missing handler: ${name}`);
    }
    return { name, ...((handler as { description?: string })?.description ? { description: (handler as { description: string }).description } : {}) };
  }).sort((a, b) => a.name.localeCompare(b.name));
  mkdirSync(join(outputRoot, 'cli'), { recursive: true });
  writeFileSync(join(outputRoot, 'cli', 'commands.json'), `${JSON.stringify({ schemaVersion: 1, commands: entries }, null, 2)}\n`);
}

async function generateMcpIndex(): Promise<void> {
  const mcpModule = await import(pathToFileURL(join(repoRoot, 'src', 'mcp', 'index.js')).href);
  const mcp = mcpModule.default ?? mcpModule;
  if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp)) throw new Error('src/mcp/index.js must export one MCP config object');
  mkdirSync(join(outputRoot, 'mcp'), { recursive: true });
  writeFileSync(
    join(outputRoot, 'mcp', 'index.json'),
    `${JSON.stringify({ ...mcp, transport: mcp.transport ?? 'stdio' }, null, 2)}\n`,
  );
}

function copyShellRuntime(): void {
  const source = join(repoRoot, 'bin');
  const target = join(outputRoot, 'bin');
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (extname(name) === '.js') continue;
    copyFile(join(source, name), join(target, name));
  }
}

function vendorChromeDevtoolsMcp(): void {
  const packageJson = require.resolve('chrome-devtools-mcp/package.json');
  const packageRoot = dirname(packageJson);
  const target = join(outputRoot, 'vendor', 'chrome-devtools-mcp');
  copyTree(join(packageRoot, 'build', 'src'), join(target, 'src'));
  copyFile(join(packageRoot, 'LICENSE'), join(target, 'LICENSE'));
  const upstream = JSON.parse(readFileSync(packageJson, 'utf-8')) as { name: string; version: string };
  writeFileSync(
    join(target, 'package.json'),
    `${JSON.stringify({ name: upstream.name, version: upstream.version, private: true, type: 'module' }, null, 2)}\n`,
  );
}

function replaceOutputContents(): void {
  assertDistSwapSafe();
  const backupRoot = join(repoRoot, `.dist-previous-${process.pid}-${Date.now()}`);
  mkdirSync(finalOutputRoot, { recursive: true });
  mkdirSync(backupRoot, { recursive: true });
  for (const entry of readdirSync(finalOutputRoot)) {
    if (entry === buildWatchDirName) continue;
    renameSync(join(finalOutputRoot, entry), join(backupRoot, entry));
  }
  try {
    for (const entry of readdirSync(outputRoot)) {
      renameSync(join(outputRoot, entry), join(finalOutputRoot, entry));
    }
    rmSync(outputRoot, { recursive: true, force: true });
    const buildWatchDir = join(finalOutputRoot, buildWatchDirName);
    mkdirSync(buildWatchDir, { recursive: true });
    writeFileSync(join(buildWatchDir, 'stamp'), `${Date.now()}\n`);
    rmSync(backupRoot, { recursive: true, force: true });
  } catch (error) {
    for (const entry of readdirSync(finalOutputRoot)) {
      if (entry === buildWatchDirName) continue;
      rmSync(join(finalOutputRoot, entry), { recursive: true, force: true });
    }
    for (const entry of readdirSync(backupRoot)) {
      renameSync(join(backupRoot, entry), join(finalOutputRoot, entry));
    }
    rmSync(backupRoot, { recursive: true, force: true });
    throw error;
  }
}

async function main(): Promise<void> {
  rmSync(outputRoot, { recursive: true, force: true });
  mkdirSync(outputRoot, { recursive: true });
  writeFileSync(join(outputRoot, 'package.json'), `${JSON.stringify({ private: true, type: 'commonjs' }, null, 2)}\n`);

  await Promise.all([
    bundleNodeCjs(join(repoRoot, 'cli', 'index.js'), join(outputRoot, 'cli', 'index.js')),
    bundleNodeCjs(join(repoRoot, 'service', 'index.js'), join(outputRoot, 'service', 'index.js')),
    bundleNodeCjs(join(repoRoot, 'service', 'runner.js'), join(outputRoot, 'service', 'runner.js')),
    bundleNodeCjs(join(repoRoot, 'src', 'mcp', 'server.js'), join(outputRoot, 'mcp', 'server.js')),
    bundleNodeCjs(join(repoRoot, 'bin', 'broker.js'), join(outputRoot, 'bin', 'broker.js')),
    bundleNodeCjs(join(repoRoot, 'bin', 'open-session.js'), join(outputRoot, 'bin', 'open-session.js')),
    bundleBrowserEsm(join(repoRoot, 'dashboard', 'index.js'), join(outputRoot, 'dashboard', 'index.js')),
    bundleBrowserEsm(join(repoRoot, 'novnc', 'viewer.js'), join(outputRoot, 'novnc', 'viewer.js'), [
      cursorAliasPlugin(join(novncRoot, 'core', 'util', 'cursor.js')),
    ]),
  ]);

  copyShellRuntime();
  copyTree(join(repoRoot, 'skills'), join(outputRoot, 'skills'));
  copyFile(join(repoRoot, 'novnc', 'vnc.html'), join(outputRoot, 'novnc', 'vnc.html'));
  copyFile(join(novncRoot, 'LICENSE.txt'), join(outputRoot, 'novnc', 'LICENSE.txt'));
  vendorChromeDevtoolsMcp();
  await generateCliIndex();
  await generateMcpIndex();

  assertNoSymlinks(outputRoot);
  replaceOutputContents();
  console.log('agent-chrome plugin build passed');
}

main().catch(error => {
  rmSync(outputRoot, { recursive: true, force: true });
  throw error;
});
