import { describe, it, expect, afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');
const temp = mkdtempSync(join(tmpdir(), 'agent-chrome-home-'));
const envScript = join(root, 'dist', 'bin', 'env.sh');

afterAll(() => rmSync(temp, { recursive: true, force: true }));

function readRuntimeEnv(extraEnv: Record<string, string> = {}): {
  dataRoot: string;
  profile: string;
  run: string;
  logs: string;
  runtimeTmp: string;
  manifests: string;
} {
  const output = execFileSync(
    'bash',
    [
      '-c',
      'source "$1"; printf "%s\n" "$ACS_DATA_ROOT" "$ACS_PROFILE" "$ACS_RUN" "$ACS_LOGS" "$ACS_TMP" "$ACS_MANIFESTS"',
      'bash',
      envScript,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: temp,
        AGENT_CHROME_HOME: '',
        ACS_DATA_ROOT: '',
        ACS_PROFILE: '',
        ACS_RUN: '',
        ACS_LOGS: '',
        ACS_TMP: '',
        ACS_MANIFESTS: '',
        BOTMUX_PLUGIN_HOME: join(temp, '.botmux', 'plugins', 'agent-chrome'),
        ...extraEnv,
      },
    },
  );
  const [dataRoot, profile, run, logs, runtimeTmp, manifests] = output.trim().split('\n');
  return { dataRoot, profile, run, logs, runtimeTmp, manifests };
}

function assertRuntimeLayout(actual: ReturnType<typeof readRuntimeEnv>, expectedRoot: string): void {
  const expected = {
    dataRoot: expectedRoot,
    profile: join(expectedRoot, 'profile'),
    run: join(expectedRoot, 'run'),
    logs: join(expectedRoot, 'logs'),
    runtimeTmp: join(expectedRoot, 'tmp'),
    manifests: join(expectedRoot, 'run', 'manifests'),
  };
  for (const [name, value] of Object.entries(expected)) {
    expect(actual[name as keyof typeof actual], `${name} mismatch`).toBe(value);
    if (name !== 'dataRoot') expect(existsSync(value), `${name} directory was not created`).toBe(true);
  }
}

describe('runtime home layout (bin/env.sh)', () => {
  it('defaults to ~/.agent-chrome and creates the standard subdirectories', () => {
    const defaultRoot = join(temp, '.agent-chrome');
    assertRuntimeLayout(readRuntimeEnv(), defaultRoot);
  });

  it('honors AGENT_CHROME_HOME', () => {
    const namedHome = join(temp, 'named-home');
    assertRuntimeLayout(readRuntimeEnv({ AGENT_CHROME_HOME: namedHome }), namedHome);
  });

  it('lets ACS_DATA_ROOT override the data root', () => {
    const namedHome = join(temp, 'named-home');
    const explicitRoot = join(temp, 'explicit-root');
    assertRuntimeLayout(readRuntimeEnv({ AGENT_CHROME_HOME: namedHome, ACS_DATA_ROOT: explicitRoot }), explicitRoot);
  });
});
