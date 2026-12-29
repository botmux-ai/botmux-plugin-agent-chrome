import { describe, it, expect, afterEach } from 'bun:test';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { distBin, makeTempLayout, runBash, type TempLayout } from '../helpers/acs';

const cleanupScript = join(distBin, 'cleanup.sh');

// Every path below is login/personal state that cleanup must never touch.
const PROTECTED_FILES = [
  'Default/Cookies',
  'Default/Cookies-journal',
  'Default/Login Data',
  'Default/Login Data-journal',
  'Default/Web Data',
  'Default/Preferences',
  'Default/Secure Preferences',
  'Local State',
  'Default/Local Storage/leveldb/0001.log',
  'Default/Session Storage/0001.log',
  'Default/Sessions/Session_0001',
  'Default/IndexedDB/https_example.indexeddb.leveldb/0001.log',
];

function seedProtected(layout: TempLayout): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const rel of PROTECTED_FILES) {
    const full = join(layout.profile, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    const content = `login-state-${rel}-${Math.random().toString(36).slice(2)}`;
    writeFileSync(full, content);
    hashes[rel] = content;
  }
  return hashes;
}

function assertProtectedIntact(layout: TempLayout, hashes: Record<string, string>): void {
  for (const [rel, content] of Object.entries(hashes)) {
    const full = join(layout.profile, rel);
    expect(readFileSync(full, 'utf8'), `${rel} must be preserved byte-for-byte`).toBe(content);
  }
}

function seedJunk(layout: TempLayout): void {
  const p = layout.profile;
  const big = Buffer.alloc(3 * 1024 * 1024, 0x78);
  mkdirSync(join(p, 'BrowserMetrics'), { recursive: true });
  writeFileSync(join(p, 'BrowserMetrics', 'bm-old-1.pma'), big);
  writeFileSync(join(p, 'BrowserMetrics', 'bm-old-2.pma'), big);
  mkdirSync(join(p, 'Crashpad', 'reports'), { recursive: true });
  mkdirSync(join(p, 'Crashpad', 'completed'), { recursive: true });
  writeFileSync(join(p, 'Crashpad', 'reports', 'a.dmp'), 'dump');
  writeFileSync(join(p, 'Crashpad', 'completed', 'b.dmp'), 'dump');
  for (const rel of [
    'ShaderCache',
    'GrShaderCache',
    'GraphiteDawnCache',
    'Default/GPUCache',
    'Default/DawnWebGPUCache',
    'Default/DawnGraphiteCache',
  ]) {
    mkdirSync(join(p, rel), { recursive: true });
    writeFileSync(join(p, rel, 'cache.bin'), 'shader');
  }
  mkdirSync(join(p, 'Default', 'Cache'), { recursive: true });
  writeFileSync(join(p, 'Default', 'Cache', 'data_0'), big);
  mkdirSync(join(p, 'Default', 'Code Cache'), { recursive: true });
  writeFileSync(join(p, 'Default', 'Code Cache', 'js_0'), big);

  mkdirSync(layout.tmp, { recursive: true });
  writeFileSync(join(layout.tmp, 'stale.tmp'), 'old');
  utimesSync(join(layout.tmp, 'stale.tmp'), new Date(Date.now() - 25 * 3600_000), new Date(Date.now() - 25 * 3600_000));
  writeFileSync(join(layout.tmp, 'fresh.tmp'), 'new');

  mkdirSync(layout.logs, { recursive: true });
  writeFileSync(join(layout.logs, 'small.log'), 'small');
  const tailMarker = 'TAIL_MARKER_EOF';
  writeFileSync(join(layout.logs, 'big.log'), `${'x'.repeat(2 * 1024 * 1024)}${tailMarker}`);
}

function cleanupEnv(layout: TempLayout, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ACS_DATA_ROOT: layout.data,
    ACS_PROFILE: layout.profile,
    ACS_LOGS: layout.logs,
    ACS_TMP: layout.tmp,
    ACS_RUN: layout.run,
    ACS_CHROME_CACHE_MAX_MB: '1',
    ACS_LOG_MAX_MB: '1',
    ACS_LOG_KEEP_MB: '1',
    ACS_TMP_MAX_AGE_HOURS: '24',
    ...extra,
  };
}

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

describe('cleanup.sh prelaunch', () => {
  it('removes metrics/crashpad/shader/over-limit caches, old tmp and rotates logs while keeping login state', async () => {
    const layout = makeTempLayout();
    const hashes = seedProtected(layout);
    seedJunk(layout);

    const result = await runBash(cleanupScript, ['prelaunch'], cleanupEnv(layout));
    expect(result.code, result.stderr + result.stdout).toBe(0);

    // Stateless artifacts gone.
    expect(readdirSafe(join(layout.profile, 'BrowserMetrics'))).toEqual([]);
    expect(readdirSafe(join(layout.profile, 'Crashpad', 'reports'))).toEqual([]);
    expect(readdirSafe(join(layout.profile, 'Crashpad', 'completed'))).toEqual([]);
    for (const rel of [
      'ShaderCache',
      'GrShaderCache',
      'GraphiteDawnCache',
      'Default/GPUCache',
      'Default/DawnWebGPUCache',
      'Default/DawnGraphiteCache',
    ]) {
      expect(exists(join(layout.profile, rel))).toBe(false);
    }
    expect(readdirSafe(join(layout.profile, 'Default', 'Cache'))).toEqual([]);
    expect(readdirSafe(join(layout.profile, 'Default', 'Code Cache'))).toEqual([]);

    // Tmp age policy.
    expect(exists(join(layout.tmp, 'stale.tmp'))).toBe(false);
    expect(exists(join(layout.tmp, 'fresh.tmp'))).toBe(true);

    // Log rotation keeps the tail within the cap.
    const bigLog = join(layout.logs, 'big.log');
    expect(statSync(bigLog).size).toBeLessThanOrEqual(1024 * 1024 + 64);
    expect(readFileSync(bigLog, 'utf8').endsWith('TAIL_MARKER_EOF')).toBe(true);
    expect(readFileSync(join(layout.logs, 'small.log'), 'utf8')).toBe('small');

    // Login state byte-for-byte intact.
    assertProtectedIntact(layout, hashes);
  });

  it('disables cache clearing when ACS_CHROME_CACHE_MAX_MB=0', async () => {
    const layout = makeTempLayout();
    seedProtected(layout);
    const big = Buffer.alloc(3 * 1024 * 1024, 0x78);
    mkdirSync(join(layout.profile, 'Default', 'Cache'), { recursive: true });
    writeFileSync(join(layout.profile, 'Default', 'Cache', 'data_0'), big);

    const result = await runBash(
      cleanupScript,
      ['prelaunch'],
      cleanupEnv(layout, { ACS_CHROME_CACHE_MAX_MB: '0' }),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(exists(join(layout.profile, 'Default', 'Cache', 'data_0'))).toBe(true);
  });

  it('skips destructive profile cleanup while Chrome is running for the same profile', async () => {
    const layout = makeTempLayout();
    const hashes = seedProtected(layout);
    seedJunk(layout);

    const chromeLike = spawnFakeChrome(layout, layout.profile);
    children.push(chromeLike);
    await waitForProcessArg(chromeLike, layout.profile);

    const result = await runBash(cleanupScript, ['prelaunch'], cleanupEnv(layout));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('still owns');
    // Conservative: nothing profile-side was removed.
    expect(readdirSafe(join(layout.profile, 'BrowserMetrics'))).toHaveLength(2);
    expect(exists(join(layout.profile, 'Default', 'Cache', 'data_0'))).toBe(true);
    assertProtectedIntact(layout, hashes);
  });

  it('matches running Chrome and open handles literally for paths with + and [ characters', async () => {
    const layout = makeTempLayout();
    // Profile path containing regex/glob metacharacters.
    const weirdProfile = join(layout.root, 'prof[+]dir');
    const metricsDir = join(weirdProfile, 'BrowserMetrics');
    mkdirSync(metricsDir, { recursive: true });
    writeFileSync(join(metricsDir, 'held.pma'), Buffer.alloc(1024));
    mkdirSync(join(weirdProfile, 'Default', 'Cache'), { recursive: true });
    writeFileSync(join(weirdProfile, 'Default', 'Cache', 'data_0'), Buffer.alloc(3 * 1024 * 1024, 0x78));

    const chromeLike = spawnFakeChrome(layout, weirdProfile);
    children.push(chromeLike);
    await waitForProcessArg(chromeLike, weirdProfile);

    const env = cleanupEnv(layout, {
      ACS_PROFILE: weirdProfile,
      ACS_CHROME_CACHE_MAX_MB: '1',
      ACS_METRICS_MIN_AGE_MIN: '0',
      ACS_METRICS_KEEP: '0',
    });

    // Prelaunch must detect the running process by exact cmdline equality.
    const pre = await runBash(cleanupScript, ['prelaunch'], env);
    expect(pre.code, pre.stderr).toBe(0);
    expect(pre.stdout).toContain('still owns');
    expect(exists(join(weirdProfile, 'Default', 'Cache', 'data_0'))).toBe(true);

    // Hold a metrics file open and confirm runtime protection uses literal
    // readlink comparison (not glob/regex path matching).
    const fd = openSync(join(metricsDir, 'held.pma'), 'r');
    try {
      const runtime = await runBash(cleanupScript, ['runtime'], env);
      expect(runtime.code, runtime.stderr).toBe(0);
      expect(exists(join(metricsDir, 'held.pma'))).toBe(true);
    } finally {
      closeSync(fd);
    }
  });
});

describe('cleanup.sh runtime', () => {
  it('removes aged unopened .pma files, keeps newest and open handles, leaves caches alone', async () => {
    const layout = makeTempLayout();
    const hashes = seedProtected(layout);
    const metricsDir = join(layout.profile, 'BrowserMetrics');
    mkdirSync(metricsDir, { recursive: true });

    // Stagger mtimes so newest-first ordering is deterministic.
    const ageMinutes: Record<string, number> = {
      'pma-old-1.pma': 40,
      'pma-old-2.pma': 30,
      'pma-old-3.pma': 20,
    };
    for (const [name, minutes] of Object.entries(ageMinutes)) {
      const file = join(metricsDir, name);
      writeFileSync(file, Buffer.alloc(1024, 0x61));
      const when = new Date(Date.now() - minutes * 60_000);
      utimesSync(file, when, when);
    }
    // Newer file must survive the min-age window.
    writeFileSync(join(metricsDir, 'pma-fresh.pma'), Buffer.alloc(1024));

    // Hold the oldest file open, like a live Chrome metrics handle.
    const heldPath = join(metricsDir, 'pma-old-1.pma');
    const fd = openSync(heldPath, 'r');

    // Over-limit cache must NOT be touched at runtime.
    const cacheDir = join(layout.profile, 'Default', 'Cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'data_0'), Buffer.alloc(3 * 1024 * 1024, 0x78));

    // Aged crash dump removed; fresh dump kept.
    const reports = join(layout.profile, 'Crashpad', 'reports');
    mkdirSync(reports, { recursive: true });
    const oldDmp = join(reports, 'old.dmp');
    writeFileSync(oldDmp, 'x');
    utimesSync(oldDmp, new Date(Date.now() - 2 * 3600_000), new Date(Date.now() - 2 * 3600_000));
    writeFileSync(join(reports, 'fresh.dmp'), 'x');

    const result = await runBash(
      cleanupScript,
      ['runtime'],
      cleanupEnv(layout, { ACS_METRICS_MIN_AGE_MIN: '10', ACS_CRASHPAD_MAX_AGE_HOURS: '1' }),
    );
    expect(result.code, result.stderr + result.stdout).toBe(0);

    const remaining = readdirSafe(metricsDir).sort();
    // Keep the newest 2 (fresh + old-3); the open oldest handle is protected;
    // the unopened middle-aged file is deleted.
    expect(exists(heldPath)).toBe(true);
    expect(exists(join(metricsDir, 'pma-fresh.pma'))).toBe(true);
    expect(exists(join(metricsDir, 'pma-old-3.pma'))).toBe(true);
    expect(exists(join(metricsDir, 'pma-old-2.pma'))).toBe(false);
    expect(remaining).not.toContain('pma-old-2.pma');
    closeSync(fd);

    expect(exists(join(cacheDir, 'data_0'))).toBe(true);
    expect(exists(oldDmp)).toBe(false);
    expect(exists(join(reports, 'fresh.dmp'))).toBe(true);
    assertProtectedIntact(layout, hashes);
  });
});

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

// Spawn a long-lived interpreter process whose argv contains the exact
// --user-data-dir argument (via a script file so the runtime does not parse
// the flag as its own option).
function spawnFakeChrome(layout: TempLayout, profile: string): ChildProcess {
  const script = join(layout.binDir, 'fake-chrome.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  return spawn(process.execPath, [script, `--user-data-dir=${profile}`], { stdio: 'ignore' });
}

async function waitForProcessArg(child: ChildProcess, profile: string): Promise<void> {
  const needle = `--user-data-dir=${profile}`;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const cmdline = readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').replace(/\0/g, '\n');
      if (cmdline.includes(needle)) return;
    } catch {
      // process not visible yet
    }
    if (child.exitCode !== null) throw new Error('fake chrome process exited early');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`fake chrome did not expose ${needle}`);
}

function readdirSafe(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
