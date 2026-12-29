import { describe, it, expect } from 'bun:test';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { distBin, makeTempLayout, runBash } from '../helpers/acs';

const cleanupScript = join(distBin, 'cleanup.sh');

function makeFakeBin(layout: ReturnType<typeof makeTempLayout>): {
  binDir: string;
  callLog: string;
} {
  const binDir = join(layout.root, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  const callLog = join(layout.root, 'fake-calls.log');
  // These interceptors must never delete anything: any invocation is recorded
  // and fails loudly. A correct root guard exits before calling find/rm.
  const script = (name: string) => `#!/bin/sh
printf '%s %s\\n' "${name}" "$*" >> "${callLog}"
exit 99
`;
  writeFileSync(join(binDir, 'find'), script('find'));
  writeFileSync(join(binDir, 'rm'), script('rm'));
  chmodSync(join(binDir, 'find'), 0o755);
  chmodSync(join(binDir, 'rm'), 0o755);
  return { binDir, callLog };
}

function envWithRoot(
  layout: ReturnType<typeof makeTempLayout>,
  fakeBinDir: string,
  overrides: Record<string, string>,
): NodeJS.ProcessEnv {
  return {
    ACS_DATA_ROOT: layout.data,
    ACS_PROFILE: layout.profile,
    ACS_LOGS: layout.logs,
    ACS_TMP: layout.tmp,
    ACS_RUN: layout.run,
    PATH: `${fakeBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    ...overrides,
  };
}

type Layout = ReturnType<typeof makeTempLayout>;

describe('cleanup.sh root path guard', () => {
  const dangerousRoots: Array<{
    envVar: string;
    label: string;
    name: string;
    value: (layout: Layout) => string;
  }> = [
    { envVar: 'ACS_PROFILE', label: 'PROFILE', name: 'double slash', value: () => '//' },
    { envVar: 'ACS_PROFILE', label: 'PROFILE', name: 'dot slash', value: () => '/.' },
    { envVar: 'ACS_PROFILE', label: 'PROFILE', name: 'tmp parent', value: () => '/tmp/..' },
    {
      envVar: 'ACS_PROFILE',
      label: 'PROFILE',
      name: 'symlink to root',
      value: (layout) => {
        const link = join(layout.root, 'root-link');
        symlinkSync('/', link);
        return link;
      },
    },
    { envVar: 'ACS_LOGS', label: 'LOGS', name: 'logs double slash', value: () => '//' },
    { envVar: 'ACS_TMP', label: 'TMP', name: 'tmp parent traversal', value: () => '/tmp/..' },
  ];

  it.each(dangerousRoots)('rejects $name before invoking find/rm', async ({ envVar, label, value }) => {
    const layout = makeTempLayout();
    const { binDir, callLog } = makeFakeBin(layout);
    const raw = value(layout);

    const result = await runBash(
      cleanupScript,
      ['prelaunch'],
      envWithRoot(layout, binDir, { [envVar]: raw }),
    );

    // Best-effort skip: the script exits 0 after refusing, never deleting.
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).toContain('refusing unsafe');
    expect(result.stderr).toContain(label);
    // Neither the fake find nor fake rm was reached.
    expect(existsSync(callLog)).toBe(false);
  });

  it('preserves top-level symlink non-follow semantics for shader caches', async () => {
    const layout = makeTempLayout();
    const target = join(layout.root, 'shader-target');
    mkdirSync(join(target, 'nested'), { recursive: true });
    writeFileSync(join(target, 'nested', 'keep.txt'), 'keep');
    // The named top-level cache entry is a symlink to an outside directory.
    symlinkSync(target, join(layout.profile, 'ShaderCache'));

    const result = await runBash(
      cleanupScript,
      ['prelaunch'],
      {
        ACS_DATA_ROOT: layout.data,
        ACS_PROFILE: layout.profile,
        ACS_LOGS: layout.logs,
        ACS_TMP: layout.tmp,
        ACS_RUN: layout.run,
        ACS_CHROME_CACHE_MAX_MB: '256',
      },
    );
    expect(result.code, result.stderr + result.stdout).toBe(0);

    // rm -rf on the symlink removes only the link; the target tree is intact.
    expect(existsSync(join(layout.profile, 'ShaderCache'))).toBe(false);
    expect(existsSync(join(target, 'nested', 'keep.txt'))).toBe(true);
  });
});
