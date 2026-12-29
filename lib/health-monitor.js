'use strict';

// Periodic broker health monitoring for service/runner.js.
//
// The interval callback must never reject: an unhandled rejection from the
// timer could crash the healthy runner (and leave the broker child behind).
// State reset is best-effort and only logged when the tracker confirms the
// file was actually removed.

function createHealthMonitor(options = {}) {
  const {
    healthCheck,
    getBroker,
    getInstanceId,
    tracker,
    resetWindowMs = 60_000,
    onFailure,
    log = console,
    isActive = () => true,
    now = () => Date.now(),
  } = options;

  if (typeof healthCheck !== 'function') throw new Error('healthCheck is required');
  if (typeof getBroker !== 'function') throw new Error('getBroker is required');
  if (typeof getInstanceId !== 'function') throw new Error('getInstanceId is required');
  if (!tracker || typeof tracker.read !== 'function' || typeof tracker.reset !== 'function') {
    throw new Error('tracker is required');
  }

  let healthySince = null;
  let timer = null;

  async function tick() {
    if (!isActive()) return 'skipped';
    try {
      const state = await healthCheck();
      const broker = getBroker();
      const instanceId = getInstanceId();

      if (state?.pid === broker?.pid && state?.serviceInstanceId === instanceId) {
        const currentTime = now();
        if (healthySince === null) healthySince = currentTime;

        if (tracker.read().consecutiveFailures > 0 && currentTime - healthySince >= resetWindowMs) {
          const resetOk = tracker.reset('healthy stable window elapsed');
          if (resetOk) {
            log.log('[runner] service stable; startup failure backoff reset');
          } else {
            log.warn('[runner] failure state reset did not complete; will retry');
          }
          return resetOk ? 'reset' : 'reset-failed';
        }
        return 'healthy';
      }

      healthySince = null;
      if (typeof onFailure === 'function') {
        await onFailure('health check failed');
      }
      return 'failure';
    } catch (error) {
      // Never let an unexpected monitor error become an unhandled rejection.
      log.error('[runner] health check tick failed:', error?.message || error);
      return 'error';
    }
  }

  function start(intervalMs) {
    stop();
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function resetHealthySince() {
    healthySince = null;
  }

  return { tick, start, stop, resetHealthySince };
}

module.exports = { createHealthMonitor };
