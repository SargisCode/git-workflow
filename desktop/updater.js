import { app, Notification, shell } from 'electron';
import { rmSync } from 'node:fs';
import { installAppImage, installMac, keepDebPackage, macBundle, startWindowsInstaller } from '../src/app/update-install.js';
import { installKind, RELEASES_PAGE, UpdateService } from '../src/app/updates.js';
import { UsageError } from '../src/utils/errors.js';

const FIRST_CHECK = 20 * 1000;
const INTERVAL = 60 * 60 * 1000;
const STALE = 30 * 60 * 1000;
const REMIND_AFTER_FAILURE = 15 * 60 * 1000;

export class Updater {
  #service;
  #send;
  #focus;
  #busyReason;
  #onQuit;
  #onChange;
  #notified = null;
  #notification = null;
  #timeout = null;
  #interval = null;
  #reminder = null;

  constructor({ fetch, dataDir, send, focus, busyReason, onQuit = () => {}, onChange = () => {} }) {
    const arch = app.runningUnderARM64Translation ? 'arm64' : process.arch;
    const kind = installKind({ platform: process.platform, arch, appImage: process.env.APPIMAGE ?? null, packaged: app.isPackaged });
    this.#service = new UpdateService({ fetch, version: app.getVersion(), kind, dir: dataDir });
    this.#send = send;
    this.#focus = focus;
    this.#busyReason = busyReason;
    this.#onQuit = onQuit;
    this.#onChange = onChange;
    rmSync(this.#service.downloads, { recursive: true, force: true });
  }

  get automatic() {
    return this.#service.settings().automatic;
  }

  start() {
    if (!app.isPackaged) return;
    this.#timeout = setTimeout(() => {
      void this.#automatic();
    }, FIRST_CHECK);
    this.#interval = setInterval(() => {
      void this.#automatic();
    }, INTERVAL);
  }

  wake() {
    if (!this.#interval) return;
    const last = this.#service.settings().lastCheck ?? 0;
    if (Date.now() - last >= STALE) void this.#automatic();
  }

  stop() {
    clearTimeout(this.#reminder);
    this.#reminder = null;
    clearTimeout(this.#timeout);
    clearInterval(this.#interval);
    this.#timeout = null;
    this.#interval = null;
  }

  async #automatic() {
    if (!this.automatic) return;
    try {
      await this.#service.check();
    } catch {
      return;
    }
    this.#announce();
  }

  #announce() {
    const status = this.#service.status();
    const latest = status.latest;
    if (!latest?.newer || latest.version === status.skipped || this.#notified === latest.version) return;
    this.#notified = latest.version;
    this.#send('update-available');
    if (!Notification.isSupported()) return;
    this.#notification = new Notification({
      title: `Prism ${latest.version} is available`,
      body: status.installable ? 'Click to update.' : 'Click to see what is new.',
    });
    this.#notification.on('click', () => {
      this.#focus();
      this.#send('update-open');
    });
    this.#notification.show();
  }

  methods() {
    return {
      'updates.status': () => this.#service.status(),
      'updates.check': async () => {
        const status = await this.#service.check();
        if (status.latest?.newer) this.#notified = status.latest.version;
        return status;
      },
      'updates.setAutomatic': (args) => {
        const status = this.#service.setAutomatic(args?.on === true);
        this.#onChange();
        return status;
      },
      'updates.skip': (args) => this.#service.skip(args?.version),
      'updates.openPage': () => {
        shell.openExternal(this.#service.latest?.page ?? `${RELEASES_PAGE}latest`);
        return true;
      },
      'updates.install': () => this.#install(),
    };
  }

  async #install() {
    const reason = this.#busyReason();
    if (reason) throw new UsageError(reason, { hint: 'Wait until it finishes or stop it, then update.' });
    const version = this.#service.latest?.version;
    try {
      return await this.#attempt();
    } catch (error) {
      this.#failed(version, error);
      throw error;
    }
  }

  #failed(version, error) {
    this.#notified = null;
    clearTimeout(this.#reminder);
    if (this.#interval) {
      this.#reminder = setTimeout(() => {
        void this.#automatic();
      }, REMIND_AFTER_FAILURE);
    }
    if (!version || !Notification.isSupported()) return;
    const reason = String(error?.message ?? error).split('\n')[0].slice(0, 120);
    this.#notification = new Notification({
      title: `Updating to Prism ${version} didn't finish`,
      body: `${reason} Click to try again.`,
    });
    this.#notification.on('click', () => {
      this.#focus();
      this.#send('update-open');
    });
    this.#notification.show();
  }

  async #attempt() {
    const service = this.#service;
    const version = service.latest?.version;
    const file = await service.download();
    const reason = this.#busyReason();
    if (reason) throw new UsageError(reason, { hint: 'Stop it, then update again.' });
    service.phase = 'installing';
    try {
      if (service.kind === 'mac-arm64' || service.kind === 'mac-x64') {
        await installMac({ dmg: file, bundle: macBundle(process.execPath), version });
        rmSync(file, { force: true });
        this.#restart();
        return { restarting: true, version };
      }
      if (service.kind === 'appimage') {
        const target = installAppImage({ file, target: process.env.APPIMAGE });
        rmSync(file, { force: true });
        this.#restart({ execPath: target });
        return { restarting: true, version };
      }
      if (service.kind === 'windows') {
        startWindowsInstaller({ installer: file });
        setTimeout(() => {
          this.#onQuit();
          app.quit();
        }, 600);
        return { restarting: true, version };
      }
      if (service.kind === 'deb') {
        const kept = keepDebPackage({ file, downloads: app.getPath('downloads') });
        service.phase = 'idle';
        return { manual: true, version, ...kept };
      }
      throw new UsageError('This system has no installer.');
    } catch (error) {
      service.phase = 'error';
      service.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  #restart(options) {
    setTimeout(() => {
      this.#onQuit();
      app.relaunch(options);
      app.quit();
    }, 600);
  }
}
