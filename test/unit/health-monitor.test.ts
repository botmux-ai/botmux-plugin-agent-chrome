import { describe, it, expect } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createHealthMonitor } = require('../../lib/health-monitor.js') as {
  createHealthMonitor: (opts: Record<string, unknown>) => {
    tick: () => Promise<string>;
    start: (ms: number) => void;
    stop: () => void;
  };
};

function makeMonitor(overrides: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const warnings: string[] = [];
  const monitor = createHealthMonitor({
    healthCheck: async () => ({ pid: 7, serviceInstanceId: 'inst' }),
    getBroker: () => ({ pid: 7 }),
    getInstanceId: () => 'inst',
    tracker: {
      read: () => ({ consecutiveFailures: 4 }),
      reset: () => true,
    },
    resetWindowMs: 0,
    now: () => 1_000,
    onFailure: () => {},
    log: {
      log: (...args: unknown[]) => logs.push(args.join(' ')),
      warn: (...args: unknown[]) => warnings.push(args.join(' ')),
      error: (...args: unknown[]) => warnings.push(args.join(' ')),
    },
    ...overrides,
  });
  return { monitor, logs, warnings };
}

describe('health monitor reset resilience', () => {
  it('logs reset only when the tracker confirms deletion', async () => {
    const { monitor, logs } = makeMonitor();
    const result = await monitor.tick();
    expect(result).toBe('reset');
    expect(logs.some(line => line.includes('backoff reset'))).toBe(true);
  });

  it('does not throw and does not log success when reset returns false', async () => {
    const { monitor, logs, warnings } = makeMonitor({
      tracker: { read: () => ({ consecutiveFailures: 4 }), reset: () => false },
    });
    await expect(monitor.tick()).resolves.toBe('reset-failed');
    expect(logs).toEqual([]);
    expect(warnings.some(line => line.includes('reset did not complete'))).toBe(true);
  });

  it('swallows an unexpected reset error instead of rejecting the timer callback', async () => {
    const { monitor, warnings } = makeMonitor({
      tracker: {
        read: () => ({ consecutiveFailures: 4 }),
        reset: () => { throw new Error('rmSync exploded'); },
      },
    });
    await expect(monitor.tick()).resolves.toBe('error');
    expect(warnings.some(line => line.includes('health check tick failed'))).toBe(true);
  });

  it('reports failure when the broker health payload does not match', async () => {
    let failureKind = '';
    const { monitor } = makeMonitor({
      healthCheck: async () => null,
      onFailure: (kind: string) => { failureKind = kind; },
    });
    await expect(monitor.tick()).resolves.toBe('failure');
    expect(failureKind).toBe('health check failed');
  });

  it('stops the interval cleanly', () => {
    const { monitor } = makeMonitor();
    monitor.start(50);
    monitor.stop();
    monitor.stop();
  });
});
