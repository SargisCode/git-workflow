import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Appearance } from '../../src/app/appearance.js';

const dirs = [];
const setup = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-appearance-'));
  dirs.push(dir);
  const theme = {
    themeSource: 'system',
    get shouldUseDarkColors() {
      return this.themeSource !== 'light';
    },
  };
  return { dir, theme, appearance: new Appearance({ dir: path.join(dir, 'data'), theme }) };
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Appearance', () => {
  it('follows the system until a theme is chosen', () => {
    const { appearance, theme } = setup();
    expect(appearance.apply()).toEqual({ theme: 'system', dark: true });
    expect(theme.themeSource).toBe('system');
  });

  it('saves the choice, applies it and tells listeners', () => {
    const { appearance, dir, theme } = setup();
    const seen = [];
    appearance.onChange((status) => seen.push(status));
    expect(appearance.set('light')).toEqual({ theme: 'light', dark: false });
    expect(theme.themeSource).toBe('light');
    expect(JSON.parse(readFileSync(path.join(dir, 'data', 'appearance.json'), 'utf8'))).toEqual({ theme: 'light' });
    expect(seen).toEqual([{ theme: 'light', dark: false }]);
    theme.themeSource = 'system';
    expect(new Appearance({ dir: path.join(dir, 'data'), theme }).apply().theme).toBe('light');
  });

  it('lets a command-line theme win for one run without saving it', () => {
    const { appearance, theme } = setup();
    appearance.set('dark');
    expect(appearance.apply('light').theme).toBe('light');
    expect(appearance.value).toBe('dark');
    expect(theme.themeSource).toBe('light');
  });

  it('rejects unknown themes and ignores a damaged file', () => {
    const { appearance, dir } = setup();
    expect(() => appearance.set('blue')).toThrow(/Unknown appearance/);
    appearance.set('dark');
    writeFileSync(path.join(dir, 'data', 'appearance.json'), '{oops');
    expect(appearance.value).toBe('system');
  });
});
