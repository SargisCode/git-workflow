import { createRequire } from 'node:module';
import path from 'node:path';

const FILES = {
  '/vendor/xterm.mjs': ['@xterm/xterm', 'lib/xterm.mjs'],
  '/vendor/xterm.css': ['@xterm/xterm', 'css/xterm.css'],
  '/vendor/addon-fit.mjs': ['@xterm/addon-fit', 'lib/addon-fit.mjs'],
  '/vendor/addon-search.mjs': ['@xterm/addon-search', 'lib/addon-search.mjs'],
  '/vendor/inter-latin.woff2': ['@fontsource-variable/inter', 'files/inter-latin-wght-normal.woff2'],
  '/vendor/inter-latin-ext.woff2': ['@fontsource-variable/inter', 'files/inter-latin-ext-wght-normal.woff2'],
  '/vendor/inter-cyrillic.woff2': ['@fontsource-variable/inter', 'files/inter-cyrillic-wght-normal.woff2'],
};

const require = createRequire(import.meta.url);

export function vendorFile(pathname) {
  if (!Object.hasOwn(FILES, pathname)) return null;
  const [name, file] = FILES[pathname];
  return path.join(path.dirname(require.resolve(`${name}/package.json`)), file);
}
