import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUNDLE_ID, installAppImage, installMac, keepDebPackage, macBundle, startWindowsInstaller } from '../../src/app/update-install.js';
import { cleanupTemp, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

function fakeApp(dir, { id = BUNDLE_ID, version, marker }) {
  const bundle = path.join(dir, 'git-workflow.app');
  mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(
    path.join(bundle, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>\n`,
  );
  writeFileSync(path.join(bundle, 'Contents', 'MacOS', 'git-workflow'), marker);
  return bundle;
}

function dmgOf(source, out) {
  execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-fs', 'HFS+', '-volname', 'git-workflow', '-srcfolder', source, '-ov', '-format', 'UDZO', out]);
  return out;
}

const marker = (bundle) => readFileSync(path.join(bundle, 'Contents', 'MacOS', 'git-workflow'), 'utf8');

describe.runIf(process.platform === 'darwin')('installMac', () => {
  it('replaces the running app bundle with the one from the disk image', async () => {
    const root = tempDir('gw-mac update ñ-');
    const apps = path.join(root, 'Applications');
    mkdirSync(apps);
    const bundle = fakeApp(apps, { version: '1.0.0', marker: 'old' });
    const source = path.join(root, 'source');
    mkdirSync(source);
    fakeApp(source, { version: '1.2.0', marker: 'new' });
    const dmg = dmgOf(source, path.join(root, 'new.dmg'));
    expect(macBundle(path.join(bundle, 'Contents', 'MacOS', 'git-workflow'))).toBe(bundle);
    await installMac({ dmg, bundle, version: '1.2.0' });
    expect(marker(bundle)).toBe('new');
    expect(readdirSync(apps)).toEqual(['git-workflow.app']);
    expect(execFileSync('/sbin/mount').toString()).not.toContain('git-workflow-update-');
  }, 60000);

  it('leaves the installed app alone when the disk image holds something else', async () => {
    const root = tempDir('gw-mac-refuse-');
    const apps = path.join(root, 'Applications');
    mkdirSync(apps);
    const bundle = fakeApp(apps, { version: '1.0.0', marker: 'old' });
    const stranger = path.join(root, 'stranger');
    mkdirSync(stranger);
    fakeApp(stranger, { id: 'com.example.other', version: '1.2.0', marker: 'evil' });
    await expect(installMac({ dmg: dmgOf(stranger, path.join(root, 'a.dmg')), bundle, version: '1.2.0' })).rejects.toThrow(/not git-workflow/);
    const older = path.join(root, 'older');
    mkdirSync(older);
    fakeApp(older, { version: '1.1.0', marker: 'older' });
    await expect(installMac({ dmg: dmgOf(older, path.join(root, 'b.dmg')), bundle, version: '1.2.0' })).rejects.toThrow(/version 1.1.0, not 1.2.0/);
    expect(marker(bundle)).toBe('old');
    expect(readdirSync(apps)).toEqual(['git-workflow.app']);
  }, 60000);

  it('refuses an app that macOS runs from a translocated copy', async () => {
    await expect(installMac({ dmg: '/nowhere.dmg', bundle: '/private/var/folders/x/AppTranslocation/ABC/d/git-workflow.app', version: '1.2.0' })).rejects.toThrow(/temporary read-only copy/);
    await expect(installMac({ dmg: '/nowhere.dmg', bundle: null, version: '1.2.0' })).rejects.toThrow(/not running from an app bundle/);
  });
});

describe('installAppImage', () => {
  it('swaps the AppImage file in place and keeps it executable', () => {
    const dir = tempDir('gw-appimage ñ-');
    const target = path.join(dir, 'git-workflow-1.0.0-linux-x86_64.AppImage');
    writeFileSync(target, 'old');
    chmodSync(target, 0o755);
    const file = path.join(dir, 'download.AppImage');
    writeFileSync(file, 'new');
    installAppImage({ file, target });
    expect(readFileSync(target, 'utf8')).toBe('new');
    if (process.platform !== 'win32') expect(statSync(target).mode & 0o111).toBe(0o111);
    expect(readdirSync(dir).sort()).toEqual(['download.AppImage', 'git-workflow-1.0.0-linux-x86_64.AppImage']);
    expect(() => installAppImage({ file, target: null })).toThrow(/not running from an AppImage/);
  });
});

describe('Windows and Debian', () => {
  it('starts the installer silently without a shell and detached', () => {
    const calls = [];
    const start = (file, args, options) => {
      calls.push({ file, args, options });
      return { unref: () => calls.push('unref') };
    };
    startWindowsInstaller({ installer: 'C:\\Users\\Me Ñ\\AppData\\git-workflow-1.2.0-windows-x64-setup.exe', start });
    expect(calls[0]).toMatchObject({ args: ['--updated', '/S', '--force-run'], options: { detached: true, stdio: 'ignore' } });
    expect(calls[0].options.shell).toBeUndefined();
    expect(calls[1]).toBe('unref');
  });

  it('moves a verified .deb to Downloads and gives the install command', () => {
    const dir = tempDir('gw-deb-');
    const downloads = path.join(dir, 'Downloads');
    mkdirSync(downloads);
    const file = path.join(dir, 'git-workflow-1.2.0-linux-amd64.deb');
    writeFileSync(file, 'package');
    const kept = keepDebPackage({ file, downloads });
    expect(kept).toEqual({ file: path.join(downloads, 'git-workflow-1.2.0-linux-amd64.deb'), command: 'sudo apt install ./git-workflow-1.2.0-linux-amd64.deb' });
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(kept.file, 'utf8')).toBe('package');
  });
});
