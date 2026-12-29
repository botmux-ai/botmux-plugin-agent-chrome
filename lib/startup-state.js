'use strict';

// Consecutive startup-failure backoff state for service/runner.js.
//
// The external service supervisor (PM2/Botmux) restarts the runner when it
// exits. Without an in-runner backoff, a broken environment (dead X lock,
// missing Chrome, ...) makes the runner exit every few seconds, which both
// hammers the supervisor and creates one ~4 MiB BrowserMetrics file per
// attempt. The runner records consecutive failures in a small bounded JSON
// file under $ACS_RUN and sleeps an increasing delay before exiting; the
// state survives supervisor restarts. A stable health period resets it.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const DEFAULT_HEALTHY_RESET_MS = 60_000;
const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_CLEANUP_INTERVAL_MS = 3_600_000;

function parseMsList(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback.slice();
  }
  const parts = String(value)
    .split(',')
    .map(part => Number(part.trim()));
  if (parts.length === 0 || parts.some(n => !Number.isFinite(n) || n < 0)) {
    return fallback.slice();
  }
  return parts;
}

function parseMs(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// count is 1-based consecutive failure count. The last schedule step is
// held as the cap.
function backoffDelayFor(count, schedule) {
  const list = schedule && schedule.length > 0 ? schedule : DEFAULT_BACKOFF_MS;
  const index = Math.max(1, Math.trunc(count) || 1) - 1;
  return list[Math.min(index, list.length - 1)];
}

function createFailureTracker({ stateFile, schedule = DEFAULT_BACKOFF_MS } = {}) {
  if (!stateFile) throw new Error('createFailureTracker requires stateFile');

  function emptyState() {
    return {
      consecutiveFailures: 0,
      lastFailureAt: null,
      lastFailureKind: null,
      lastError: null,
      lastBackoffMs: 0,
      totalFailures: 0,
    };
  }

  function nonNegativeInt(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
  }

  function read() {
    try {
      const raw = fs.readFileSync(stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      const count = Number(parsed?.consecutiveFailures);
      return {
        ...emptyState(),
        ...(parsed && typeof parsed === 'object' ? parsed : {}),
        consecutiveFailures: Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0,
        totalFailures: nonNegativeInt(parsed?.totalFailures),
      };
    } catch {
      return emptyState();
    }
  }

  function tmpPath() {
    return `${stateFile}.tmp-${process.pid}`;
  }

  function write(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = tmpPath();
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch (error) {
      // Never leave a half-written temp file behind; the caller still has the
      // in-memory count and must keep backing off.
      try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }

  function recordFailure(kind, detail) {
    const state = read();
    state.consecutiveFailures += 1;
    state.totalFailures += 1;
    state.lastFailureAt = new Date().toISOString();
    state.lastFailureKind = String(kind || 'unknown');
    state.lastError = detail === undefined || detail === null
      ? null
      : String(detail?.message || detail).slice(0, 500);
    state.lastBackoffMs = backoffDelayFor(state.consecutiveFailures, schedule);

    let persisted = true;
    try {
      write(state);
    } catch (error) {
      persisted = false;
      console.warn(
        `[runner] failed to persist failure state to ${stateFile}: ${error?.message || error}`,
      );
      // write() already removes its temp file; make sure no .tmp-<pid> residue
      // remains even if the failure happened before/during cleanup.
      try { fs.rmSync(tmpPath(), { force: true }); } catch { /* best effort */ }
    }

    return {
      count: state.consecutiveFailures,
      delayMs: state.lastBackoffMs,
      state,
      persisted,
    };
  }

  // Best-effort reset. Returns true only when the state file was actually
  // removed; a filesystem error must never propagate into the health timer and
  // kill the healthy runner.
  function reset() {
    if (!fs.existsSync(stateFile)) return false;
    try {
      // Validate the file is readable JSON, but removal is still attempted for
      // a corrupt/zero-count file so a stale marker cannot linger forever.
      try {
        const state = read();
        if (state.consecutiveFailures > 0) {
          // count is informational; nothing else to do before removal.
        }
      } catch {
        // ignore parse problems; removal below is authoritative
      }
      fs.rmSync(stateFile, { force: true });
    } catch (error) {
      console.warn(`[runner] failed to reset failure state ${stateFile}: ${error?.message || error}`);
      return false;
    }
    return !fs.existsSync(stateFile);
  }

  return { stateFile, read, write, recordFailure, reset };
}

module.exports = {
  DEFAULT_BACKOFF_MS,
  DEFAULT_HEALTHY_RESET_MS,
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_CLEANUP_INTERVAL_MS,
  parseMsList,
  parseMs,
  backoffDelayFor,
  createFailureTracker,
};
