import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const THEMES = ['system', 'light', 'dark'];

export class Appearance {
  #file;
  #dir;
  #theme;
  #listeners = new Set();

  constructor({ dir, theme }) {
    this.#dir = dir;
    this.#file = path.join(dir, 'appearance.json');
    this.#theme = theme;
  }

  get value() {
    try {
      const saved = JSON.parse(readFileSync(this.#file, 'utf8'));
      return THEMES.includes(saved.theme) ? saved.theme : 'system';
    } catch {
      return 'system';
    }
  }

  apply(override = null) {
    const theme = THEMES.includes(override) ? override : this.value;
    this.#theme.themeSource = theme;
    return this.status();
  }

  set(theme) {
    if (!THEMES.includes(theme)) throw new Error(`Unknown appearance “${theme}”. Use system, light or dark.`);
    mkdirSync(this.#dir, { recursive: true });
    writeFileSync(this.#file, `${JSON.stringify({ theme }, null, 2)}\n`);
    const status = this.apply(theme);
    for (const listener of this.#listeners) listener(status);
    return status;
  }

  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  status() {
    return { theme: this.#theme.themeSource, dark: Boolean(this.#theme.shouldUseDarkColors) };
  }
}
