import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');

async function loadDashboard(): Promise<{ copyText: (value: string) => Promise<void> }> {
  const source = readFileSync(resolve(root, 'dist', 'dashboard', 'index.js'), 'utf8');
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

function setGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

describe('dashboard copyText helper', () => {
  it('uses the Clipboard API when available', async () => {
    const dashboard = await loadDashboard();
    expect(typeof dashboard.copyText).toBe('function');

    let clipboardValue: string | null = null;
    setGlobal('navigator', { clipboard: { writeText: async (value: string) => { clipboardValue = value; } } });
    await dashboard.copyText('clipboard-value');
    expect(clipboardValue).toBe('clipboard-value');
  });

  it('falls back to a hidden textarea + execCommand when Clipboard API is absent', async () => {
    const dashboard = await loadDashboard();

    let appended: unknown = null;
    let command: string | null = null;
    let removed = false;
    const textarea = {
      value: '',
      style: {},
      setAttribute() {},
      focus() {},
      select() {},
      setSelectionRange() {},
      remove() { removed = true; },
    };
    setGlobal('navigator', {});
    setGlobal('document', {
      body: { appendChild(node: unknown) { appended = node; } },
      createElement(tag: string) {
        expect(tag).toBe('textarea');
        return textarea;
      },
      execCommand(value: string) {
        command = value;
        return true;
      },
    });

    await dashboard.copyText('fallback-value');
    expect(appended).toBe(textarea);
    expect(textarea.value).toBe('fallback-value');
    expect(command).toBe('copy');
    expect(removed).toBe(true);
  });
});
