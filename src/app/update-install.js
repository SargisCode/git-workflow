import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

export const BUNDLE_ID = 'dev.gitworkflow.desktop';

export function execTool(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 180000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new UsageError(`${path.basename(file)} failed: ${String(stderr || error.message).trim()}`));
      else resolve(String(stdout));
    });
  });
}

function writable(target, where) {
  try {
    accessSync(target, constants.W_OK);
  } catch {
    throw new UsageError(`git-workflow cannot replace itself in ${where}.`, { hint: 'Download the installer from the release page and install it yourself.' });
  }
}

export function macBundle(execPath) {
  const bundle = path.resolve(execPath, '..', '..', '..');
  return bundle.endsWith('.app') ? bundle : null;
}

export async function readBundle(bundle, run = execTool) {
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  const read = async (key) => (await run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist])).trim();
  return { id: await read('CFBundleIdentifier'), version: await read('CFBundleShortVersionString') };
}

export async function installMac({ dmg, bundle, version, run = execTool }) {
  if (!bundle) throw new UsageError('git-workflow is not running from an app bundle.');
  if (bundle.includes('/AppTranslocation/')) {
    throw new UsageError('macOS is running git-workflow from a temporary read-only copy.', { hint: 'Move git-workflow to the Applications folder, open it from there and update again.' });
  }
  const parent = path.dirname(bundle);
  writable(parent, parent);
  writable(bundle, parent);
  const id = randomBytes(4).toString('hex');
  const staged = path.join(parent, `.git-workflow-update-${id}.app`);
  const old = path.join(parent, `.git-workflow-old-${id}.app`);
  const mount = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-update-'));
  let attached = false;
  try {
    await run('/usr/bin/hdiutil', ['attach', dmg, '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, '-quiet']);
    attached = true;
    const apps = readdirSync(mount).filter((name) => name.endsWith('.app'));
    if (apps.length !== 1) throw new UsageError('The downloaded disk image does not hold exactly one app.');
    const source = path.join(mount, apps[0]);
    const info = await readBundle(source, run);
    if (info.id !== BUNDLE_ID) throw new UsageError('The downloaded app is not git-workflow.');
    if (info.version !== version) throw new UsageError(`The downloaded app is version ${info.version}, not ${version}.`);
    await run('/usr/bin/ditto', [source, staged]);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  } finally {
    if (attached) await run('/usr/bin/hdiutil', ['detach', mount, '-quiet', '-force']).catch(() => {});
    try {
      rmdirSync(mount);
    } catch {}
  }
  renameSync(bundle, old);
  try {
    renameSync(staged, bundle);
  } catch (error) {
    renameSync(old, bundle);
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
  rmSync(old, { recursive: true, force: true });
  return bundle;
}

export function installAppImage({ file, target }) {
  if (!target || !existsSync(target)) throw new UsageError('git-workflow is not running from an AppImage.');
  const dir = path.dirname(target);
  writable(dir, dir);
  const staged = path.join(dir, `.git-workflow-update-${randomBytes(4).toString('hex')}.AppImage`);
  try {
    copyFileSync(file, staged);
    chmodSync(staged, 0o755);
    renameSync(staged, target);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
  return target;
}

export function startWindowsInstaller({ installer, start = spawn }) {
  const child = start(installer, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return installer;
}

export function keepDebPackage({ file, downloads }) {
  const target = path.join(downloads, path.basename(file));
  rmSync(target, { force: true });
  try {
    renameSync(file, target);
  } catch {
    copyFileSync(file, target);
    rmSync(file, { force: true });
  }
  return { file: target, command: `sudo apt install ./${path.basename(target)}` };
}
