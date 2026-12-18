import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const MARK = '__GIT_WORKFLOW_PATH__';
const VIRTUALBOX_DMI_FILES = ['product_name', 'sys_vendor', 'board_name', 'bios_vendor'];

export function loginShellPath(env = process.env, platform = process.platform) {
  if (platform === 'win32') return null;
  const fallbackShell = platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
  const shell = env.SHELL && path.isAbsolute(env.SHELL) ? env.SHELL : fallbackShell;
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

export function needsSoftwareRendering(platform = process.platform, dmiDir = '/sys/class/dmi/id') {
  if (platform !== 'linux') return false;
  for (const file of VIRTUALBOX_DMI_FILES) {
    try {
      if (/virtualbox|innotek/i.test(readFileSync(path.join(dmiDir, file), 'utf8'))) return true;
    } catch {}
  }
  return false;
}

export function configureGraphics(app, { platform = process.platform, dmiDir = '/sys/class/dmi/id', env = process.env } = {}) {
  if (!needsSoftwareRendering(platform, dmiDir)) return false;
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  const disabledFeatures = app.commandLine.getSwitchValue('disable-features');
  const features = disabledFeatures
    ? disabledFeatures
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  if (!features.includes('Vulkan')) {
    app.commandLine.appendSwitch('disable-features', [...features, 'Vulkan'].join(','));
  }
  if (env.DISPLAY && !app.commandLine.hasSwitch('ozone-platform')) {
    app.commandLine.appendSwitch('ozone-platform', 'x11');
  }
  return true;
}
