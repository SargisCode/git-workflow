import { execFileSync } from 'node:child_process';
import path from 'node:path';

const MARK = '__GIT_WORKFLOW_PATH__';

export function loginShellPath(env = process.env, platform = process.platform) {
  if (platform === 'win32') return null;
  const shell = env.SHELL && path.isAbsolute(env.SHELL) ? env.SHELL : '/bin/zsh';
  try {
    const out = execFileSync(shell, ['-ilc', `printf '${MARK}%s${MARK}' "$PATH"`], {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    });
    return new RegExp(`${MARK}(.*)${MARK}`).exec(out)?.[1] || null;
  } catch {
    return null;
  }
}

export function mergedPath(first, second) {
  const seen = new Set();
  return [first, second]
    .filter(Boolean)
    .flatMap((value) => value.split(path.delimiter))
    .filter((entry) => entry && !seen.has(entry) && seen.add(entry))
    .join(path.delimiter);
}

export function prepareEnvironment(env = process.env) {
  const shellPath = loginShellPath(env);
  if (shellPath) env.PATH = mergedPath(shellPath, env.PATH);
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
