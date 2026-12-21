import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

const isExecutable = (file) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const variants = (file, env, platform) => {
  if (platform !== 'win32' || path.extname(file)) return [file];
  return (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((extension) => `${file}${extension.toLowerCase()}`);
};

export function findExecutable(name, { cwd = process.cwd(), env = process.env, platform = process.platform } = {}) {
  const hasDirectory = name.includes('/') || (platform === 'win32' && name.includes('\\'));
  const bases = hasDirectory ? [path.resolve(cwd, name)] : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(path.resolve(cwd, dir), name));
  let denied = null;
  for (const base of bases) {
    for (const file of variants(base, env, platform)) {
      if (!isFile(file)) continue;
      if (isExecutable(file)) return { path: file, denied: null };
      denied ??= file;
    }
  }
  return { path: null, denied };
}
