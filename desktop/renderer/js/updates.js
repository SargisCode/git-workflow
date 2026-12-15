import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { dialog, showError, toast } from './ui.js';

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const INSTALL_TEXT = {
  'mac-arm64': 'replaces git-workflow in its current folder and restarts it',
  'mac-x64': 'replaces git-workflow in its current folder and restarts it',
  appimage: 'replaces the AppImage file and restarts git-workflow',
  windows: 'closes git-workflow, runs the installer and opens the new version',
  deb: 'saves the package in your Downloads folder; you install it with one command, because that needs your administrator password',
};

export class Updates {
  #app;
  #card = null;
  #shown = null;
  #installing = false;

  constructor(app) {
    this.#app = app;
  }

  listen() {
    window.gitWorkflow.onCommand((command) => {
      if (this.#app.locked) return;
      if (command === 'check-updates') void this.check();
      else if (command === 'update-open') void this.open();
      else if (command === 'update-available') void this.refresh();
      else if (command === 'updates-changed') void this.refresh({ announce: false });
    });
  }

  get #button() {
    return document.getElementById('update-button');
  }

  async refresh({ announce = true } = {}) {
    let status;
    try {
      status = await call('updates.status');
    } catch {
      return null;
    }
    this.#render(status, announce);
    return status;
  }

  #pending(status) {
    return status.latest?.newer && status.latest.version !== status.skipped ? status.latest : null;
  }

  #render(status, announce) {
    const latest = this.#pending(status);
    const node = this.#button;
    if (node) {
      node.hidden = !latest;
      node.title = latest ? `git-workflow ${latest.version} is available` : '';
      if (latest) {
        node.onclick = () => {
          void this.open();
        };
      }
    }
    if (!latest) {
      this.#card?.remove();
      this.#card = null;
      return;
    }
    if (announce && this.#shown !== latest.version) this.#showCard(status, latest);
  }

  #showCard(status, latest) {
    this.#shown = latest.version;
    this.#card?.remove();
    const close = () => {
      this.#card?.remove();
      this.#card = null;
    };
    this.#card = h(
      'div',
      { class: 'toast update-card', role: 'status' },
      icon('sparkle'),
      h(
        'div',
        { class: 'toast-body' },
        h('div', { class: 'toast-title' }, `git-workflow ${latest.version} is available`),
        h('div', { class: 'toast-detail' }, `You have ${status.current}.`),
        h(
          'div',
          { class: 'update-card-actions' },
          button(status.installable ? 'Update now' : 'Details', {
            kind: 'primary',
            small: true,
            onClick: () => {
              close();
              this.open();
            },
          }),
          button('Later', { small: true, onClick: close }),
        ),
      ),
      h('button', { class: 'toast-close', type: 'button', title: 'Dismiss', onClick: close }, icon('close')),
    );
    document.getElementById('toasts').append(this.#card);
  }

  async check() {
    try {
      const status = await call('updates.check');
      this.#render(status, false);
      if (status.latest?.newer) return this.open(status);
      toast('success', `git-workflow ${status.current} is the latest version.`);
    } catch (error) {
      showError(error);
    }
    return null;
  }

  async open(known = null) {
    if (this.#installing) return null;
    const status = known ?? (await call('updates.status').catch(() => null));
    const latest = status?.latest;
    if (!latest?.newer) return this.check();
    this.#card?.remove();
    this.#card = null;
    const note = h('p', { class: 'muted' }, this.#explain(status));
    const released = latest.published ? ` Released ${new Date(latest.published).toLocaleDateString()}.` : '';
    const choice = await dialog({
      title: `Update to git-workflow ${latest.version}`,
      description: `You have ${status.current}.${released}`,
      wide: true,
      body: h('div', { class: 'update-dialog' }, h('h3', {}, "What's new"), h('div', { class: 'remote-text' }, latest.notes.trim() ? latest.notes : h('span', { class: 'muted' }, 'No release notes.')), note),
      actions: [
        { label: 'Skip this version', value: () => 'skip' },
        { label: 'Release page', value: () => 'page' },
        { label: 'Later', value: () => null },
        ...(status.installable ? [{ label: 'Update now', primary: true, value: () => 'install' }] : []),
      ],
    });
    if (choice === 'skip') {
      await call('updates.skip', { version: latest.version }).catch(showError);
      return this.refresh({ announce: false });
    }
    if (choice === 'page') return call('updates.openPage').catch(showError);
    if (choice === 'install') return this.#install(latest);
    return null;
  }

  #explain(status) {
    const latest = status.latest;
    if (status.installable) {
      return `Update now downloads ${megabytes(latest.asset.size)} from GitHub, checks it against the release's published SHA-256 checksum, and ${INSTALL_TEXT[status.kind]}. Your repositories and settings are kept.`;
    }
    if (status.kind) return `Version ${latest.version} has no installer for this system. Open the release page to see what it offers.`;
    return 'This copy of git-workflow runs from source, so it cannot update itself. Pull the new version instead, or install the app from the release page.';
  }

  #phaseLabel(status) {
    if (status?.phase === 'installing') return 'Installing…';
    if (status?.phase !== 'downloading') return 'Preparing…';
    const progress = status.progress;
    if (!progress) return 'Downloading…';
    const amount = `${megabytes(progress.received)} of ${megabytes(progress.total)}`;
    if (status.retry) return `Connection interrupted, retrying (${status.retry.attempt} of ${status.retry.of}): ${amount}`;
    return `Downloading ${amount}`;
  }

  async #install(latest) {
    this.#installing = true;
    const body = h('div', { class: 'clone-progress' });
    let finish = null;
    let timer = null;
    const show = (status) => {
      const progress = status?.progress;
      const percent = progress?.total ? Math.floor((progress.received / progress.total) * 100) : 0;
      const label = this.#phaseLabel(status);
      replace(
        body,
        h('div', { class: 'clone-progress-head' }, h('span', { class: 'spin-dot' }), h('strong', {}, label), status?.phase === 'downloading' ? h('span', { class: 'muted' }, `${percent}%`) : null),
        h('div', { class: 'clone-bar' }, h('span', { style: `width: ${status?.phase === 'installing' ? 100 : Math.max(percent, 3)}%` })),
      );
    };
    show(null);
    const shown = dialog({
      title: `Updating to git-workflow ${latest.version}`,
      description: 'Keep git-workflow open until the update finishes.',
      body,
      actions: [],
      bind: (close) => {
        finish = close;
      },
    });
    const poll = async () => show(await call('updates.status').catch(() => null));
    timer = setInterval(() => {
      void poll();
    }, 400);
    try {
      const result = await call('updates.install');
      clearInterval(timer);
      if (result.restarting) {
        replace(body, h('div', { class: 'banner success' }, icon('check'), h('span', { class: 'grow' }, `Version ${result.version} is installed. git-workflow is restarting…`)));
        return shown;
      }
      finish?.(null);
      if (result.manual) return this.#manual(result);
    } catch (error) {
      clearInterval(timer);
      finish?.(null);
      showError(error);
    } finally {
      this.#installing = false;
    }
    return null;
  }

  #manual(result) {
    return dialog({
      title: `git-workflow ${result.version} is downloaded`,
      description: 'The package matches its published checksum. Installing it needs your administrator password, so run this command in a terminal:',
      body: h('div', { class: 'update-dialog' }, h('pre', { class: 'remote-text' }, `cd "${result.file.replace(/[/\\][^/\\]*$/, '')}"\n${result.command}`), h('p', { class: 'muted' }, `Saved as ${result.file}. Restart git-workflow afterwards.`)),
      actions: [
        { label: 'Copy command', value: () => call('clipboard.writeText', { text: result.command }).then(() => void toast('success', 'Copied the command.'), showError) },
        { label: 'Done', primary: true, value: () => true },
      ],
    });
  }
}
