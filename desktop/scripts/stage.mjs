import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(DESKTOP, '..');
const OUT = path.join(DESKTOP, 'build', 'app');
const desktopPackage = JSON.parse(readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
const RUNTIME = {
  '@fontsource-variable/inter': ['files/inter-latin-wght-normal.woff2', 'files/inter-latin-ext-wght-normal.woff2', 'files/inter-cyrillic-wght-normal.woff2'],
  'node-pty': ['lib', 'prebuilds'],
  yaml: ['dist', 'browser'],
  '@xterm/xterm': ['lib/xterm.mjs', 'css'],
  '@xterm/addon-fit': ['lib/addon-fit.mjs'],
  '@xterm/addon-search': ['lib/addon-search.mjs'],
};
const missing = Object.keys(desktopPackage.dependencies).filter((name) => !Object.hasOwn(RUNTIME, name));
if (missing.length) throw new Error(`Say in scripts/stage.mjs which files to ship for: ${missing.join(', ')}`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(path.join(OUT, 'desktop'), { recursive: true });
for (const entry of readdirSync(DESKTOP)) {
  if (/\.(m?js|cjs)$/.test(entry)) cpSync(path.join(DESKTOP, entry), path.join(OUT, 'desktop', entry));
}
cpSync(path.join(DESKTOP, 'renderer'), path.join(OUT, 'desktop', 'renderer'), { recursive: true });
cpSync(path.join(ROOT, 'src'), path.join(OUT, 'src'), { recursive: true });
for (const [name, files] of Object.entries(RUNTIME)) {
  for (const file of ['package.json', 'LICENSE', ...files]) {
    cpSync(path.join(DESKTOP, 'node_modules', name, file), path.join(OUT, 'node_modules', name, file), { recursive: true, filter: (source) => !/\.(pdb|map|test\.js)$/.test(source) });
  }
}
writeFileSync(
  path.join(OUT, 'package.json'),
  `${JSON.stringify(
    {
      name: desktopPackage.name,
      productName: 'git-workflow',
      version: desktopPackage.version,
      description: desktopPackage.description,
      license: desktopPackage.license,
      author: { name: 'Prism' },
      homepage: 'https://github.com/SargisCode/git-workflow',
      type: 'module',
      main: 'desktop/main.js',
      dependencies: desktopPackage.dependencies,
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`Staged the app in ${path.relative(ROOT, OUT)}\n`);
