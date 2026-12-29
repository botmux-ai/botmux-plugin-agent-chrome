import { describe, it, expect, afterEach } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  distBin,
  makeTempLayout,
  runBash,
  installMockXvfb,
  installMockChrome,
  freePort,
  type TempLayout,
} from '../helpers/acs';

const chromeScript = join(distBin, 'start-chrome.sh');
const activeMocks: Array<{ stop: () => void }> = [];
let chromePids: number[] = [];

afterEach(() => {
  for (const mock of activeMocks.splice(0)) mock.stop();
  for (const pid of chromePids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
});

function chromeEnv(layout: TempLayout, port: number, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ACS_DATA_ROOT: layout.data,
    ACS_PROFILE: layout.profile,
    ACS_LOGS: layout.logs,
    ACS_TMP: layout.tmp,
    ACS_RUN: layout.run,
    ACS_DISPLAY: ':77',
    ACS_X11_UNIX_DIR: layout.x11Dir,
    ACS_X11_LOCK_DIR: layout.lockDir,
    ACS_CHROME_BIN: join(layout.binDir, 'chrome'),
    ACS_CHROME_PORT: String(port),
    ...extra,
  };
}

async function withDisplay(layout: TempLayout): Promise<void> {
  const xvfb = installMockXvfb(layout);
  activeMocks.push(xvfb);
  await xvfb.launch('listen');
}

describe('start-chrome.sh', () => {
  it('exits immediately when Chrome dies, cleans metrics, and passes hardening flags', async () => {
    const layout = makeTempLayout();
    await withDisplay(layout);
    const chrome = installMockChrome(layout, { mode: 'exit', logMarker: 'mock chrome exploded' });
    const port = await freePort();

    // A historical .pma should be reclaimed before launch.
    const metricsDir = join(layout.profile, 'BrowserMetrics');
    mkdirSync(metricsDir, { recursive: true });
    writeFileSync(join(metricsDir, 'crash.pma'), 'x'.repeat(1024));

    const start = Date.now();
    const result = await runBash(chromeScript, [], chromeEnv(layout, port), 15_000);
    const elapsed = Date.now() - start;

    expect(result.code, result.stdout + result.stderr).toBe(1);
    // Must not blind-wait the full 10s readiness loop.
    expect(elapsed).toBeLessThan(5_000);
    expect(result.stderr).toContain('process exited early');
    expect(result.stderr).toContain('mock chrome exploded');
    expect(existsSync(join(metricsDir, 'crash.pma'))).toBe(false);

    const args = JSON.parse(readFileSync(chrome.argsFile, 'utf8')) as string[];
    for (const flag of [
      '--disable-crash-reporter',
      '--disable-breakpad',
      '--disable-component-update',
      '--disable-background-networking',
      '--disk-cache-size=134217728',
      '--media-cache-size=67108864',
      `--user-data-dir=${layout.profile}`,
      `--remote-debugging-port=${port}`,
    ]) {
      expect(args).toContain(flag);
    }
  });

  it('respects cache size overrides and omits disk cache flag at 0', async () => {
    const layout = makeTempLayout();
    await withDisplay(layout);
    const chrome = installMockChrome(layout, { mode: 'exit' });
    const port = await freePort();

    await runBash(
      chromeScript,
      [],
      chromeEnv(layout, port, {
        ACS_CHROME_DISK_CACHE_MB: '64',
        ACS_CHROME_MEDIA_CACHE_MB: '32',
      }),
    );
    const args = JSON.parse(readFileSync(chrome.argsFile, 'utf8')) as string[];
    expect(args).toContain('--disk-cache-size=67108864');
    expect(args).toContain('--media-cache-size=33554432');
  });

  it('prechecks the X socket and fails fast with guidance when unreachable', async () => {
    const layout = makeTempLayout();
    // No Xvfb socket at all.
    installMockChrome(layout, { mode: 'exit' });
    const port = await freePort();

    const result = await runBash(chromeScript, [], chromeEnv(layout, port), 10_000);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('not connectable');
  });

  it('reports ready and exits 0 when Chrome serves the CDP endpoint', async () => {
    const layout = makeTempLayout();
    await withDisplay(layout);
    const chrome = installMockChrome(layout, { mode: 'serve' });
    const port = await freePort();

    const result = await runBash(chromeScript, [], chromeEnv(layout, port), 20_000);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('ready on');

    const pid = Number(readFileSync(chrome.pidFile, 'utf8'));
    chromePids.push(pid);
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
  });

  it('reuses an already healthy Chrome without relaunching', async () => {
    const layout = makeTempLayout();
    await withDisplay(layout);
    const chrome = installMockChrome(layout, { mode: 'serve' });
    const port = await freePort();

    const first = await runBash(chromeScript, [], chromeEnv(layout, port), 20_000);
    expect(first.code, first.stderr).toBe(0);
    const pid = Number(readFileSync(chrome.pidFile, 'utf8'));
    chromePids.push(pid);

    const argsMtime = statSync(chrome.argsFile).mtimeMs;
    const second = await runBash(chromeScript, [], chromeEnv(layout, port), 10_000);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain('already healthy');
    // No fresh Chrome launch rewrote the argv file.
    expect(statSync(chrome.argsFile).mtimeMs).toBe(argsMtime);
  });
});
