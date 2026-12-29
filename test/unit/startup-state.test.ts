import { describe, it, expect, beforeEach, afterAll } from 'bun:test';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const state = require('../../lib/startup-state.js') as {
  DEFAULT_BACKOFF_MS: number[];
  parseMsList: (v: unknown, fallback: number[]) => number[];
  parseMs: (v: unknown, fallback: number) => number;
  backoffDelayFor: (count: number, schedule: number[]) => number;
  createFailureTracker: (opts: { stateFile: string; schedule?: number[] }) => {
    read: () => { consecutiveFailures: number; lastBackoffMs: number };
    recordFailure: (kind: string, detail?: unknown) => { count: number; delayMs: number };
    reset: (reason?: string) => boolean;
  };
};

const temp = mkdtempSync(join(tmpdir(), 'agent-chrome-backoff-'));
const stateFile = join(temp, 'start-failure-state.json');

afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe('backoff schedule parsing', () => {
  it('uses defaults for missing or invalid values', () => {
    expect(state.parseMsList(undefined, state.DEFAULT_BACKOFF_MS)).toEqual(state.DEFAULT_BACKOFF_MS);
    expect(state.parseMsList('', [1])).toEqual([1]);
    expect(state.parseMsList('abc', [1])).toEqual([1]);
    expect(state.parseMsList('1,-2,3', [1])).toEqual([1]);
    expect(state.parseMs('nope', 60_000)).toBe(60_000);
    expect(state.parseMs('', 60_000)).toBe(60_000);
    expect(state.parseMs('0', 60_000)).toBe(0);
  });

  it('parses a comma-separated schedule', () => {
    expect(state.parseMsList('100,250,900', [1])).toEqual([100, 250, 900]);
  });

  it('escalates 2s -> 5s -> 15s -> 30s -> 60s and caps at the final step', () => {
    const schedule = state.DEFAULT_BACKOFF_MS;
    expect(state.backoffDelayFor(1, schedule)).toBe(2_000);
    expect(state.backoffDelayFor(2, schedule)).toBe(5_000);
    expect(state.backoffDelayFor(3, schedule)).toBe(15_000);
    expect(state.backoffDelayFor(4, schedule)).toBe(30_000);
    expect(state.backoffDelayFor(5, schedule)).toBe(60_000);
    expect(state.backoffDelayFor(99, schedule)).toBe(60_000);
  });
});

describe('failure tracker persistence', () => {
  beforeEach(() => rmSync(stateFile, { force: true }));

  it('increments across instances and persists the escalating delay', () => {
    const schedule = [100, 300, 900];
    const first = state.createFailureTracker({ stateFile, schedule });
    expect(first.recordFailure('acs-up.sh', new Error('boom'))).toMatchObject({ count: 1, delayMs: 100 });

    // Simulate an external supervisor restart: a fresh tracker reads the file.
    const second = state.createFailureTracker({ stateFile, schedule });
    expect(second.read().consecutiveFailures).toBe(1);
    expect(second.recordFailure('acs-up.sh', 'still broken')).toMatchObject({ count: 2, delayMs: 300 });

    const third = state.createFailureTracker({ stateFile, schedule });
    expect(third.recordFailure('broker', null)).toMatchObject({ count: 3, delayMs: 900 });

    const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(persisted.consecutiveFailures).toBe(3);
    expect(persisted.lastBackoffMs).toBe(900);
    expect(persisted.lastFailureKind).toBe('broker');
    expect(persisted.totalFailures).toBe(3);
  });

  it('keeps a single bounded JSON file and resets after stability', () => {
    const tracker = state.createFailureTracker({ stateFile, schedule: [10] });
    tracker.recordFailure('health-check', 'down');
    expect(existsSync(stateFile)).toBe(true);

    const removed = tracker.reset('stable');
    expect(removed).toBe(true);
    expect(existsSync(stateFile)).toBe(false);

    // Reset is a no-op once clean.
    expect(tracker.reset('stable')).toBe(false);
  });

  it('tolerates a corrupt state file', () => {
    const tracker = state.createFailureTracker({ stateFile, schedule: [10] });
    const { mkdirSync, writeFileSync } = require('node:fs');
    mkdirSync(join(temp), { recursive: true });
    writeFileSync(stateFile, '{not json');
    expect(tracker.read().consecutiveFailures).toBe(0);
    expect(tracker.recordFailure('acs-up.sh')).toMatchObject({ count: 1, delayMs: 10 });
  });
});
