import { describe, it, expect, afterEach, afterAll } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { repoRoot, freePort } from '../helpers/acs';

const testRoot = mkdtempSync(join(tmpdir(), 'agent-chrome-runner-'));

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

const FAILING_UP = `#!/usr/bin/env bash
echo "[stub] acs-up.sh deliberately fails" >&2
exit 1
`;
const OK_UP = `#!/usr/bin/env bash
echo "[stub] acs-up.sh ok"
exit 0
`;
const DOWN = `#!/usr/bin/env bash
exit 0
`;

const FAKE_BROKER = `#!/usr/bin/env node
const http = require('node:http');
const port = Number(process.env.ACS_BROKER_PORT);
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ pid: process.pid, serviceInstanceId: process.env.ACS_SERVICE_INSTANCE_ID }));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1');
setInterval(() => {}, 1000);
`;

interface RunnerEnv {
  dist: string;
  home: string;
  run: string;
  stateFile: string;
  brokerPort: number;
}

function prepareRunner(opts: { failUp: boolean; broker?: boolean }): RunnerEnv {
  const id = Math.random().toString(36).slice(2);
  const dist = join(testRoot, `dist-${id}`);
  cpSync(join(repoRoot, 'dist'), dist, { recursive: true });
  const home = join(testRoot, `home-${id}`);
  const run = join(home, 'run');
  mkdirSync(run, { recursive: true });
  writeFileSync(join(dist, 'bin', 'acs-up.sh'), opts.failUp ? FAILING_UP : OK_UP, { mode: 0o755 });
  writeFileSync(join(dist, 'bin', 'acs-down.sh'), DOWN, { mode: 0o755 });
  if (opts.broker) {
    writeFileSync(join(dist, 'bin', 'broker.js'), FAKE_BROKER, { mode: 0o755 });
  }
  return { dist, home, run, stateFile: join(run, 'start-failure-state.json'), brokerPort: 0 };
}

function spawnRunner(env: RunnerEnv, extra: Record<string, string> = {}): ChildProcess {
  const port = env.brokerPort;
  const child = spawn(process.execPath, [join(env.dist, 'service', 'runner.js')], {
    cwd: env.dist,
    env: {
      ...process.env,
      HOME: env.home,
      ACS_ROOT: env.dist,
      ACS_DATA_ROOT: join(env.home, 'data'),
      ACS_RUN: env.run,
      ACS_LOGS: join(env.home, 'logs'),
      ACS_TMP: join(env.home, 'tmp'),
      ACS_PROFILE: join(env.home, 'data', 'profile'),
      ACS_BROKER_PORT: String(port),
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  return child;
}

function runRunnerOnce(env: RunnerEnv, extra: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawnRunner(env, extra);
    let out = '';
    let err = '';
    const start = Date.now();
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`runner timeout; out=${out}; err=${err}`));
    }, 30_000);
    child.stdout?.on('data', c => { out += String(c); });
    child.stderr?.on('data', c => { err += String(c); });
    child.on('exit', code => {
      clearTimeout(timer);
      resolvePromise({ code, out, err, ms: Date.now() - start });
    });
  });
}

async function waitForState(
  env: RunnerEnv,
  predicate: (raw: string | null) => boolean,
  timeoutMs = 10_000,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = existsSync(env.stateFile) ? readFileSync(env.stateFile, 'utf8') : null;
    if (predicate(raw)) return raw;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`state did not satisfy predicate; file exists=${existsSync(env.stateFile)}`);
}

function readState(env: RunnerEnv): { consecutiveFailures: number; lastBackoffMs: number } | null {
  if (!existsSync(env.stateFile)) return null;
  return JSON.parse(readFileSync(env.stateFile, 'utf8'));
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    let entries: string[] = [];
    try { entries = readdirSync(current); } catch { return; }
    for (const entry of entries) {
      const full = join(current, entry);
      try {
        if (statSync(full).isDirectory()) walk(full);
        else out.push(full);
      } catch { /* raced removal */ }
    }
  };
  walk(dir);
  return out;
}

afterAll(() => rmSync(testRoot, { recursive: true, force: true }));

describe('service runner startup failure backoff', () => {
  it('persists escalating delays across supervisor-style restarts', async () => {
    const env = prepareRunner({ failUp: true });
    env.brokerPort = await freePort();

    const schedule = '120,300,900';
    const first = await runRunnerOnce(env, { ACS_BACKOFF_SCHEDULE_MS: schedule });
    expect(first.code, first.err + first.out).toBe(1);
    expect(first.ms).toBeGreaterThanOrEqual(120 - 50);
    expect(first.ms).toBeLessThan(5_000);
    expect(readState(env)).toMatchObject({ consecutiveFailures: 1, lastBackoffMs: 120 });

    const second = await runRunnerOnce(env, { ACS_BACKOFF_SCHEDULE_MS: schedule });
    expect(second.code).toBe(1);
    expect(second.ms).toBeGreaterThanOrEqual(300 - 50);
    expect(readState(env)).toMatchObject({ consecutiveFailures: 2, lastBackoffMs: 300 });

    const third = await runRunnerOnce(env, { ACS_BACKOFF_SCHEDULE_MS: schedule });
    expect(third.code).toBe(1);
    expect(third.ms).toBeGreaterThanOrEqual(900 - 100);
    expect(readState(env)).toMatchObject({ consecutiveFailures: 3, lastBackoffMs: 900 });
  });

  it('interrupts the backoff sleep immediately on SIGTERM and exits 0', async () => {
    const env = prepareRunner({ failUp: true });
    env.brokerPort = await freePort();
    const child = spawnRunner(env, { ACS_BACKOFF_SCHEDULE_MS: '30000' });

    await waitForState(env, raw => (raw ?? '').includes('"consecutiveFailures": 1'));

    const start = Date.now();
    const exitCode = await new Promise<number | null>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error('SIGTERM did not stop runner in time')), 10_000);
      child.on('exit', code => {
        clearTimeout(timer);
        resolvePromise(code);
      });
      child.kill('SIGTERM');
    });
    const elapsed = Date.now() - start;
    expect(exitCode).toBe(0);
    expect(elapsed).toBeLessThan(3_000);
    // Failure state was retained for the next supervisor restart.
    expect(readState(env)?.consecutiveFailures).toBe(1);
  });

  it('still backs off when failure state cannot be persisted and leaves no tmp file', async () => {
    const env = prepareRunner({ failUp: true });
    env.brokerPort = await freePort();

    // ACS_RUN points through a regular file, so mkdir/write fail with ENOTDIR
    // for any user (including root) while read() simply sees no state.
    const blockerFile = join(env.home, 'blocker-file');
    writeFileSync(blockerFile, 'not a directory');
    const blockedRun = join(blockerFile, 'run');

    const started = Date.now();
    const result = await runRunnerOnce(env, {
      ACS_RUN: blockedRun,
      ACS_BACKOFF_SCHEDULE_MS: '150,400',
    });
    const elapsed = Date.now() - started;

    expect(result.code, result.err + result.out).toBe(1);
    // Must honor the backoff sleep rather than exiting immediately after the
    // persistence error (~83 ms in the reported failure).
    expect(elapsed).toBeGreaterThanOrEqual(150 - 50);
    expect(elapsed).toBeLessThan(5_000);

    // No temp file residue and no state file under the unwritable path.
    expect(existsSync(join(blockedRun, 'start-failure-state.json'))).toBe(false);
    const leftovers = listFiles(env.home).filter(name => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });

  it('resets the failure count after a stable health window and runs periodic cleanup', async () => {
    const env = prepareRunner({ failUp: false, broker: true });
    env.brokerPort = await freePort();
    writeFileSync(
      env.stateFile,
      JSON.stringify({ consecutiveFailures: 4, totalFailures: 4, lastBackoffMs: 60_000 }),
    );

    // Three aged .pma files; runtime cleanup keeps the newest two.
    const metricsDir = join(env.home, 'data', 'profile', 'BrowserMetrics');
    mkdirSync(metricsDir, { recursive: true });
    for (let i = 0; i < 3; i += 1) {
      writeFileSync(join(metricsDir, `m${i}.pma`), 'x'.repeat(1024));
    }

    const child = spawnRunner(env, {
      ACS_HEALTH_CHECK_INTERVAL_MS: '100',
      ACS_HEALTHY_RESET_MS: '300',
      ACS_CLEANUP_INTERVAL_MS: '200',
      ACS_METRICS_MIN_AGE_MIN: '0',
      ACS_METRICS_KEEP: '2',
    });
    let runnerOut = '';
    child.stdout?.on('data', c => { runnerOut += String(c); });
    child.stderr?.on('data', c => { runnerOut += String(c); });

    // State file removed after the stable window.
    try {
      await waitForState(env, raw => raw === null, 15_000);
    } catch (error) {
      throw new Error(`${(error as Error).message}\nrunner output:\n${runnerOut}`);
    }

    // Periodic cleanup should have trimmed one .pma.
    const deadline = Date.now() + 10_000;
    let remaining = 3;
    while (Date.now() < deadline) {
      const files = (() => {
        try { return readdirSync(metricsDir).filter(f => f.endsWith('.pma')); } catch { return []; }
      })();
      remaining = files.length;
      if (remaining <= 2) break;
      await new Promise(r => setTimeout(r, 100));
    }
    expect(remaining).toBeLessThanOrEqual(2);

    const exitCode = await new Promise<number | null>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error('runner did not exit on SIGTERM')), 10_000);
      child.on('exit', code => { clearTimeout(timer); resolvePromise(code); });
      child.kill('SIGTERM');
    });
    expect(exitCode).toBe(0);
  }, 30_000);
});
