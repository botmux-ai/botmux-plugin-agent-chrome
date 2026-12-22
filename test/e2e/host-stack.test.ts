import { describe, it, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');

/**
 * The check-*.js scenarios below drive a FULL Agent Chrome stack
 * (Xvfb/openbox + headful Chrome + broker + noVNC). They are host e2e and are
 * deliberately NOT part of the default CI gate: they only run when the operator
 * explicitly opts in with ACS_RUN_HOST_E2E=1 and a broker is reachable. On a
 * real stack `ACS_RUN_HOST_E2E=1 bun test test/e2e` executes them unchanged.
 */
const HOST_E2E_SCRIPTS: Array<[string, string]> = [
  ['3-session isolation', 'check-3session.js'],
  ['concurrent create ownership', 'check-concurrent-create.js'],
  ['DPR alignment', 'check-dpr.js'],
  ['hard isolation', 'check-isolation.js'],
  ['end-to-end real MCP', 'check-mcp-e2e.js'],
  ['real puppeteer isolation', 'check-puppeteer.js'],
  ['follow/free view modes', 'check-view-modes.js'],
  ['noVNC readiness', 'check-vnc.js'],
  ['window id mapping + occlusion', 'check-window-map.js'],
  ['read-only/writable toggle', 'check-writable-toggle.js'],
];

const enabled = process.env.ACS_RUN_HOST_E2E === '1';

async function brokerReachable(): Promise<boolean> {
  const port = process.env.ACS_BROKER_PORT || '9300';
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    return response.ok;
  } catch {
    return false;
  }
}

const brokerUp = enabled ? await brokerReachable() : false;

function runScenario(file: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('node', [resolve(root, 'test', file)], { cwd: root, env: process.env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${file} timed out`));
    }, 240_000);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

describe('host ACS stack e2e (opt-in: ACS_RUN_HOST_E2E=1 + live broker)', () => {
  for (const [name, file] of HOST_E2E_SCRIPTS) {
    it.skipIf(!enabled || !brokerUp)(name, async () => {
      const result = await runScenario(file);
      expect(result.code, `${file} failed\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`).toBe(0);
    }, 260_000);
  }
});
