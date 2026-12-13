import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(DESKTOP, '..');
const OUT = path.join(DESKTOP, 'build', 'app');
const desktopPackage = JSON.parse(readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));

rmSync(OUT, { recursive: true, force: true });
mkdirSync(path.join(OUT, 'desktop'), { recursive: true });
for (const entry of readdirSync(DESKTOP)) {
  if (/\.(m?js|cjs)$/.test(entry)) cpSync(path.join(DESKTOP, entry), path.join(OUT, 'desktop', entry));
}
cpSync(path.join(DESKTOP, 'renderer'), path.join(OUT, 'desktop', 'renderer'), { recursive: true });
cpSync(path.join(ROOT, 'src'), path.join(OUT, 'src'), { recursive: true });
writeFileSync(
  path.join(OUT, 'package.json'),
  `${JSON.stringify(
    {
      name: desktopPackage.name,
      productName: 'git-workflow',
      version: desktopPackage.version,
      description: desktopPackage.description,
      license: desktopPackage.license,
      author: { name: 'git-workflow' },
      homepage: 'https://github.com/SargisCode/git-workflow',
      type: 'module',
      main: 'desktop/main.js',
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`Staged the app in ${path.relative(ROOT, OUT)}\n`);
