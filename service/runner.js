#!/usr/bin/env node
'use strict';

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const {
  DEFAULT_BACKOFF_MS,
  DEFAULT_HEALTHY_RESET_MS,
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_CLEANUP_INTERVAL_MS,
  parseMsList,
  parseMs,
  createFailureTracker,
} = require('../lib/startup-state');
const { createHealthMonitor } = require('../lib/health-monitor');

const root = path.resolve(__dirname, '..');
const runtimeRoot = process.env.ACS_ROOT || root;
const env = {
  ...process.env,
  ACS_ROOT: runtimeRoot,
  ACS_NOVNC_WEB: process.env.ACS_NOVNC_WEB || path.join(runtimeRoot, 'novnc'),
};
const port = Number(env.ACS_BROKER_PORT || 9300);
const serviceInstanceId = crypto.randomUUID();
const brokerScript = path.join(root, 'bin', 'broker.js');
const cleanupScript = path.join(root, 'bin', 'cleanup.sh');

const backoffSchedule = parseMsList(env.ACS_BACKOFF_SCHEDULE_MS, DEFAULT_BACKOFF_MS);
const healthyResetMs = parseMs(env.ACS_HEALTHY_RESET_MS, DEFAULT_HEALTHY_RESET_MS);
const healthCheckIntervalMs = parseMs(
  env.ACS_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
);
const cleanupIntervalMs = parseMs(
  env.ACS_CLEANUP_INTERVAL_MS,
  DEFAULT_CLEANUP_INTERVAL_MS,
);

function resolveRunDir() {
  if (env.ACS_RUN) return path.resolve(env.ACS_RUN);
  // Keep the failure-state file next to the shell scripts' ACS_RUN default.
  try {
    const envSh = path.join(root, 'bin', 'env.sh');
    const result = spawnSync(
      'bash',
      ['-c', 'source "$1" >/dev/null 2>&1; printf "%s" "$ACS_RUN"', 'bash', envSh],
      { encoding: 'utf8', env },
    );
    const resolved = (result.stdout || '').trim();
    if (resolved) return resolved;
  } catch {
    // fall through to the same default as env.sh
  }
  const dataRoot = env.ACS_DATA_ROOT
    || env.AGENT_CHROME_HOME
    || path.join(os.homedir(), '.agent-chrome');
  return path.join(dataRoot, 'run');
}

const tracker = createFailureTracker({
  stateFile: path.join(resolveRunDir(), 'start-failure-state.json'),
  schedule: backoffSchedule,
});

let broker = null;
let healthMonitor = null;
let cleanupTimer = null;
let stopping = false;
let failureHandling = false;
let cleanupRunning = false;
let backoffTimer = null;
let backoffResolve = null;

function run(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [path.join(root, 'bin', script), ...args], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(`${script} exited with ${code}`));
    });
  });
}

function cleanPreviousBuilds() {
  const parent = path.dirname(root);
  for (const entry of fs.readdirSync(parent)) {
    if (entry.startsWith('.dist-previous-')) {
      fs.rmSync(path.join(parent, entry), { recursive: true, force: true });
    }
  }
}

function health() {
  return new Promise(resolve => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/health', timeout: 1000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          resolve(null);
          return;
        }
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

function portOpen() {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(300, () => finish(false));
  });
}

async function waitForPortClosed(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!await portOpen()) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

async function waitForHealth(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await health();
    if (state?.pid === broker?.pid && state?.serviceInstanceId === serviceInstanceId) return true;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

// Sleep that is interrupted immediately by SIGINT/SIGTERM shutdown.
function interruptibleSleep(ms) {
  return new Promise(resolve => {
    backoffTimer = setTimeout(() => {
      backoffTimer = null;
      backoffResolve = null;
      resolve();
    }, ms);
    backoffResolve = resolve;
  });
}

function cancelBackoff() {
  if (backoffTimer) {
    clearTimeout(backoffTimer);
    backoffTimer = null;
  }
  if (backoffResolve) {
    const resolve = backoffResolve;
    backoffResolve = null;
    resolve();
  }
}

async function stopBroker() {
  const child = broker;
  if (!child || child.exitCode !== null || child.signalCode) return;
  child.kill('SIGTERM');
  if (await waitForExit(child, 5_000)) return;
  child.kill('SIGKILL');
  await waitForExit(child, 1_000);
}

async function shutdown(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  cancelBackoff();
  if (healthMonitor) healthMonitor.stop();
  if (cleanupTimer) clearInterval(cleanupTimer);
  try {
    await stopBroker();
    await run('acs-down.sh');
  } catch (err) {
    console.error(err?.message || err);
  }
  process.exit(exitCode);
}

// Record a failure, wait the escalating backoff (persisted across supervisor
// restarts), then exit so the external supervisor restarts us. The sleep is
// interruptible by signals via shutdown().
async function handleFailure(kind, error) {
  if (stopping || failureHandling) return;
  failureHandling = true;
  if (healthMonitor) healthMonitor.stop();
  if (cleanupTimer) clearInterval(cleanupTimer);

  // Persistence must never prevent the escalating backoff sleep: a state
  // file that cannot be written must not make us exit and restart immediately.
  let count = 0;
  let delayMs = backoffSchedule[0] ?? 2_000;
  try {
    const result = tracker.recordFailure(kind, error);
    count = result.count;
    if (Number.isFinite(result.delayMs) && result.delayMs > 0) delayMs = result.delayMs;
  } catch (persistError) {
    console.warn(
      `[runner] could not persist failure state: ${persistError?.message || persistError}`,
    );
  }

  console.error(
    `[runner] ${kind} failed: ${error?.message || error}; `
      + `consecutive failures=${count}, backing off ${delayMs}ms before exit`,
  );
  await interruptibleSleep(delayMs);
  if (stopping) return;
  await shutdown(1);
}

async function runPeriodicCleanup() {
  if (cleanupRunning || stopping) return;
  cleanupRunning = true;
  try {
    await new Promise(resolve => {
      const child = spawn('bash', [cleanupScript, 'runtime'], {
        cwd: root,
        env,
        stdio: 'inherit',
      });
      child.on('error', error => {
        console.warn(`[runner] disk cleanup failed to start: ${error.message}`);
        resolve();
      });
      child.on('exit', code => {
        if (code !== 0) console.warn(`[runner] disk cleanup exited with ${code}`);
        resolve();
      });
    });
  } finally {
    cleanupRunning = false;
  }
}

process.on('SIGINT', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });

(async () => {
  try {
    await run('acs-up.sh', ['--prepare-only']);

    if (await portOpen()) {
      console.log(`[broker] replacing existing listener on :${port}`);
      await run('acs-down.sh');
      if (!await waitForPortClosed()) throw new Error(`Agent Chrome broker port ${port} did not close`);
    }

    broker = spawn(process.execPath, [brokerScript], {
      cwd: root,
      env: {
        ...env,
        ACS_SERVICE_INSTANCE_ID: serviceInstanceId,
      },
      stdio: 'inherit',
    });
    broker.once('error', error => {
      if (!stopping) {
        console.error(`Agent Chrome broker failed to start: ${error.message}`);
        void handleFailure('broker spawn', error);
      }
    });
    broker.once('exit', (code, signal) => {
      if (stopping) return;
      void handleFailure(
        'broker exited unexpectedly',
        new Error(signal ? `signal ${signal}` : `code ${code}`),
      );
    });

    if (!await waitForHealth()) {
      throw new Error(`Agent Chrome broker did not become healthy on ${port}`);
    }
    console.log(`[broker] managed child ready pid=${broker.pid} instance=${serviceInstanceId}`);
    cleanPreviousBuilds();

    healthMonitor = createHealthMonitor({
      healthCheck: health,
      getBroker: () => broker,
      getInstanceId: () => serviceInstanceId,
      tracker,
      resetWindowMs: healthyResetMs,
      isActive: () => !stopping && !failureHandling,
      onFailure: () => handleFailure(
        'health check failed',
        new Error(`broker health state mismatch on :${port}`),
      ),
    });
    healthMonitor.start(healthCheckIntervalMs);

    cleanupTimer = setInterval(() => {
      void runPeriodicCleanup();
    }, cleanupIntervalMs).unref();
  } catch (error) {
    await handleFailure('runner startup', error);
  }
})();
