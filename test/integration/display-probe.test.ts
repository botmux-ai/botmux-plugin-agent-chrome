import { describe, it, expect, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  distBin,
  makeTempLayout,
  runBash,
  installMockXvfb,
  readInvocations,
  type TempLayout,
} from '../helpers/acs';

const scripts = {
  display: join(distBin, 'start-display.sh'),
};

const activeMocks: Array<{ stop: () => void }> = [];
const layouts: TempLayout[] = [];

function newLayout(): TempLayout {
  const layout = makeTempLayout();
  layouts.push(layout);
  return layout;
}

function killLockPid(layout: TempLayout): void {
  try {
    const pid = Number(readFileSync(join(layout.lockDir, '.X77-lock'), 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL');
  } catch {
    // lock already removed
  }
}

afterEach(() => {
  for (const mock of activeMocks.splice(0)) mock.stop();
  for (const layout of layouts.splice(0)) killLockPid(layout);
});

function displayEnv(layout: TempLayout, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ACS_DATA_ROOT: layout.data,
    ACS_LOGS: layout.logs,
    ACS_DISPLAY: ':77',
    ACS_X11_UNIX_DIR: layout.x11Dir,
    ACS_X11_LOCK_DIR: layout.lockDir,
    ACS_TEST_XVFB_INVOCATIONS: join(layout.root, 'xvfb-invocations.log'),
    ACS_OPENBOX_BIN: 'acs-test-missing-openbox',
    ACS_XCOMPMGR_BIN: 'acs-test-missing-xcompmgr',
    ACS_X_WAIT_RETRIES: '20',
    ACS_X_WAIT_INTERVAL: '0.01',
    ...extra,
  };
}

function deadPid(): number {
  // spawnSync returns once the child has exited; its PID is therefore dead.
  const child = spawnSync('sh', ['-c', 'exit 0'], { encoding: 'utf8' });
  return child.pid ?? 999999;
}

describe('start-display.sh X liveness and stale lock recovery', () => {
  it('removes a stale dead-PID lock and dead socket, then starts Xvfb', async () => {
    const layout = newLayout();
    const mock = installMockXvfb(layout);
    activeMocks.push(mock);

    // Stale lock from a dead PID, plus a dead socket file.
    const dead = deadPid();
    writeFileSync(join(layout.lockDir, '.X77-lock'), `${dead}\n`);
    writeFileSync(join(layout.x11Dir, 'X77'), 'stale');

    // Another display must be left alone.
    writeFileSync(join(layout.lockDir, '.X76-lock'), 'other-server');
    writeFileSync(join(layout.x11Dir, 'X76'), 'other-socket');

    const result = await runBash(scripts.display, [], displayEnv(layout, { ACS_XVFB_BIN: mock.binPath }));
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain('removing stale lock');
    expect(result.stdout).toContain('removing stale X socket');
    expect(result.stdout).toContain('Xvfb ready');

    // The new Xvfb owns the lock and listens on the socket.
    const newPid = Number(
      readFileSync(join(layout.lockDir, '.X77-lock'), 'utf8').trim(),
    );
    expect(Number.isInteger(newPid) && newPid > 0).toBe(true);
    expect(existsSync(join(layout.x11Dir, 'X77'))).toBe(true);
    expect(readInvocations(layout)).toHaveLength(1);

    // Other display artifacts untouched.
    expect(readFileSync(join(layout.lockDir, '.X76-lock'), 'utf8')).toBe('other-server');
    expect(existsSync(join(layout.x11Dir, 'X76'))).toBe(true);

    // Missing WM/compositor degrade gracefully with no "command not found".
    expect(result.stdout).toContain('openbox');
    expect(result.stdout).toContain('not installed');
    expect(result.stdout).toContain('xcompmgr');
    expect(result.stdout).not.toContain('command not found');
  });

  it('reuses a live X server without launching another Xvfb', async () => {
    const layout = newLayout();
    const mock = installMockXvfb(layout);
    activeMocks.push(mock);
    await mock.launch('listen');

    const result = await runBash(scripts.display, [], displayEnv(layout, { ACS_XVFB_BIN: mock.binPath }));
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain('already running, reuse');
    expect(readInvocations(layout)).toHaveLength(1);

    // Lock belongs to the pre-started mock and was not rewritten.
    const pid = Number(readFileSync(join(layout.lockDir, '.X77-lock'), 'utf8').trim());
    expect(pid).toBe(mock.child?.pid);
  });

  it('does not remove the lock of a live X server whose socket is not ready', async () => {
    const layout = newLayout();
    const mock = installMockXvfb(layout);
    activeMocks.push(mock);
    await mock.launch('nosocket');
    const pidBefore = Number(readFileSync(join(layout.lockDir, '.X77-lock'), 'utf8').trim());

    const result = await runBash(scripts.display, [], displayEnv(layout, { ACS_XVFB_BIN: mock.binPath }));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('leaving its lock untouched');
    // No second Xvfb was started by the recovery path.
    expect(readInvocations(layout)).toHaveLength(1);
    const pidAfter = Number(readFileSync(join(layout.lockDir, '.X77-lock'), 'utf8').trim());
    expect(pidAfter).toBe(pidBefore);
  });

  it('reuses a live X server whose socket appears while recovery waits', async () => {
    const layout = newLayout();
    const mock = installMockXvfb(layout);
    activeMocks.push(mock);
    // Start the mock but do not await socket readiness; its lock exists first.
    const ready = mock.launch('delayed');
    const lock = join(layout.lockDir, '.X77-lock');
    const lockDeadline = Date.now() + 3_000;
    while (!existsSync(lock) && Date.now() < lockDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    const result = await runBash(
      scripts.display,
      [],
      displayEnv(layout, {
        ACS_XVFB_BIN: mock.binPath,
        ACS_X_WAIT_RETRIES: '100',
        ACS_X_WAIT_INTERVAL: '0.02',
      }),
    );
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain('became ready during recovery');
    // No second Xvfb was launched on the same display.
    expect(readInvocations(layout)).toHaveLength(1);
    await ready;
  });

  it('fails clearly when Xvfb is not installed', async () => {
    const layout = newLayout();
    const result = await runBash(
      scripts.display,
      [],
      displayEnv(layout, { ACS_XVFB_BIN: join(layout.binDir, 'does-not-exist-Xvfb') }),
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Xvfb executable not found');
  });

  it('fails fast and prints the xvfb log when Xvfb exits immediately', async () => {
    const layout = newLayout();
    const mock = installMockXvfb(layout);
    activeMocks.push(mock);

    const result = await runBash(
      scripts.display,
      [],
      displayEnv(layout, {
        ACS_XVFB_BIN: mock.binPath,
        ACS_TEST_XVFB_MODE: 'exit',
      }),
      15_000,
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Xvfb exited early');
    expect(result.stderr).toContain('mock Xvfb intentional early failure');
  });

  it('terminates a hung Xvfb at timeout and a later launch recovers the display', async () => {
    const layout = newLayout();
    const mock = installMockXvfb(layout);

    // First launch: Xvfb writes its lock but never opens the socket (hung).
    const hung = await runBash(
      scripts.display,
      [],
      displayEnv(layout, {
        ACS_XVFB_BIN: mock.binPath,
        ACS_TEST_XVFB_MODE: 'nosocket',
        ACS_X_WAIT_RETRIES: '10',
        ACS_X_WAIT_INTERVAL: '0.01',
      }),
      15_000,
    );
    expect(hung.code).not.toBe(0);
    expect(hung.stderr).toContain('did not become ready');
    expect(hung.stderr).toContain('terminating pid');
    expect(hung.stderr).toContain('removed stale lock');
    // The timed-out child and its lock must be gone so self-heal can proceed.
    expect(existsSync(join(layout.lockDir, '.X77-lock'))).toBe(false);
    expect(existsSync(join(layout.x11Dir, 'X77'))).toBe(false);

    // Second launch with a healthy Xvfb must succeed instead of being blocked
    // by the leftover live-looking lock.
    const recovered = await runBash(
      scripts.display,
      [],
      displayEnv(layout, {
        ACS_XVFB_BIN: mock.binPath,
        ACS_TEST_XVFB_MODE: 'listen',
      }),
      15_000,
    );
    expect(recovered.code, recovered.stderr + recovered.stdout).toBe(0);
    expect(recovered.stdout).toContain('Xvfb ready');
    expect(readInvocations(layout)).toHaveLength(2);
  });

  it('skips openbox/xcompmgr with no command-not-found noise when absent', async () => {
    const layout = newLayout();
    const mock = installMockXvfb(layout);
    activeMocks.push(mock);
    await mock.launch('listen');

    const result = await runBash(scripts.display, [], displayEnv(layout, { ACS_XVFB_BIN: mock.binPath }));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/command not found/i);
    expect(result.stdout).toMatch(/openbox.*not installed/);
    expect(result.stdout).toMatch(/xcompmgr.*not installed/);
  });
});
