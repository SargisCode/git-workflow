import { call } from './api.js';
import { passwordInput } from './auth.js';
import { button, h, icon, replace } from './dom.js';
import { fullDate, timeAgo } from './format.js';
import { dialog, toast } from './ui.js';

function message() {
  return h('div', { class: 'auth-message', role: 'status', hidden: true });
}

function say(node, text, tone = 'error') {
  if (!text) {
    node.hidden = true;
    return;
  }
  const error = typeof text === 'string' ? { message: text } : text;
  replace(node, icon(tone === 'error' ? 'alert' : tone === 'success' ? 'check' : 'info'), h('div', {}, h('div', {}, error.message), error.hint ? h('div', { class: 'auth-hint' }, error.hint) : null));
  node.className = `auth-message ${tone}`;
  node.hidden = false;
}

function localForm(onSubmit, ...children) {
  return h(
    'form',
    {
      class: 'settings-form',
      'data-enter': 'local',
      novalidate: true,
      onSubmit: (event) => {
        event.preventDefault();
        onSubmit();
      },
    },
    ...children,
  );
}

export class AccountSettings {
  #app;
  #account = null;
  #body = h('div', { class: 'account-settings' });
  #linking = null;

  constructor(app) {
    this.#app = app;
  }

  async open() {
    try {
      this.#account = await call('account.get');
    } catch (error) {
      this.#app.error(error);
      return;
    }
    this.#draw();
    await dialog({
      title: 'Account',
      body: this.#body,
      wide: true,
      initialFocus: null,
      actions: [{ label: 'Done', primary: true, value: () => true }],
    });
    if (this.#linking) call('github.linkCancel').catch(() => {});
    this.#linking = null;
  }

  #draw() {
    const account = this.#account;
    replace(this.#body, this.#profile(account), this.#password(), this.#lock(account), account.touchIdAvailable ? this.#touchId(account) : null, this.#github(account));
  }

  #section(title, iconName, description, ...children) {
    return h('section', { class: 'settings-section' }, h('div', { class: 'settings-head' }, icon(iconName), h('div', {}, h('h3', {}, title), description ? h('p', {}, description) : null)), ...children);
  }

  #profile(account) {
    return h(
      'div',
      { class: 'settings-profile' },
      h('span', { class: 'account-avatar large' }, account.username.slice(0, 1).toUpperCase()),
      h('div', { class: 'grow' }, h('div', { class: 'repo-name' }, account.username), h('div', { class: 'sub' }, `Account created ${fullDate(Date.parse(account.createdAt) / 1000)}`, account.lastSignIn ? ` · last sign-in ${timeAgo(Date.parse(account.lastSignIn) / 1000)}` : '')),
      button('Lock now', { iconName: 'lock', onClick: () => call('auth.lock') }),
    );
  }

  #password() {
    const current = passwordInput({ autocomplete: 'current-password' });
    const next = passwordInput({ autocomplete: 'new-password' });
    const confirm = passwordInput({ autocomplete: 'new-password' });
    const note = message();
    const submit = h('button', { type: 'submit', class: 'btn primary' }, 'Change password');
    const form = localForm(
      async () => {
        if (!current.input.value || !next.input.value) return say(note, 'Fill in the current and the new password.');
        if (next.input.value !== confirm.input.value) return say(note, 'The new passwords do not match.');
        submit.disabled = true;
        try {
          this.#account = await call('account.changePassword', { current: current.input.value, next: next.input.value });
          for (const field of [current, next, confirm]) field.input.value = '';
          say(note, 'Password changed.', 'success');
        } catch (error) {
          say(note, error);
        } finally {
          submit.disabled = false;
        }
      },
      h('div', { class: 'settings-grid' }, h('label', { class: 'field' }, 'Current password', current.node, current.caps), h('label', { class: 'field' }, 'New password', next.node, next.caps), h('label', { class: 'field' }, 'Confirm new password', confirm.node, confirm.caps)),
      h('div', { class: 'settings-actions' }, note, submit),
    );
    return this.#section('Password', 'key', 'Changing it needs the current password. Repeated wrong attempts pause sign-in.', form);
  }

  #lock(account) {
    const select = h(
      'select',
      {
        onChange: async () => {
          try {
            this.#account = await call('account.setAutoLock', { minutes: Number(select.value) });
            toast('success', `git-workflow now locks after ${select.value} minutes of inactivity.`);
          } catch (error) {
            this.#app.error(error);
          }
        },
      },
      account.autoLockChoices.map((minutes) => h('option', { value: String(minutes), selected: minutes === account.autoLockMinutes }, `After ${minutes} minutes of inactivity`)),
    );
    return this.#section('Automatic lock', 'lock', 'git-workflow also locks when the computer sleeps or the screen is locked.', h('label', { class: 'field' }, 'Lock', select));
  }

  #touchId(account) {
    const note = message();
    if (account.touchId) {
      return this.#section(
        'Touch ID',
        'fingerprint',
        'Touch ID can unlock git-workflow instead of your password.',
        h(
          'div',
          { class: 'settings-actions' },
          h('span', { class: 'tag green' }, 'On'),
          note,
          button('Turn off', {
            onClick: async () => {
              try {
                this.#account = await call('account.setTouchId', { enabled: false });
                this.#draw();
              } catch (error) {
                say(note, error);
              }
            },
          }),
        ),
      );
    }
    const password = passwordInput({ autocomplete: 'current-password', placeholder: 'Your password' });
    const form = localForm(
      async () => {
        try {
          this.#account = await call('account.setTouchId', { enabled: true, password: password.input.value });
          toast('success', 'Touch ID can now unlock git-workflow.');
          this.#draw();
        } catch (error) {
          password.input.value = '';
          say(note, error);
        }
      },
      h('div', { class: 'settings-inline' }, h('label', { class: 'field grow' }, 'Confirm with your password', password.node), h('button', { type: 'submit', class: 'btn' }, 'Turn on Touch ID')),
      note,
    );
    return this.#section('Touch ID', 'fingerprint', 'Unlock git-workflow with your fingerprint instead of your password.', form);
  }

  #github(account) {
    const github = account.github;
    const title = 'GitHub';
    const description = 'Link a GitHub account so fetch, pull and push to github.com over HTTPS sign in without prompts.';
    if (!account.secureStorage) {
      return this.#section(title, 'github', description, h('div', { class: 'auth-message error' }, icon('alert'), h('div', {}, 'This system offers no secure storage, so a GitHub token cannot be kept safely.')));
    }
    if (github.linked) {
      const note = message();
      return this.#section(
        title,
        'github',
        description,
        h(
          'div',
          { class: 'settings-profile' },
          h('span', { class: 'account-avatar github' }, icon('github')),
          h('div', { class: 'grow' }, h('div', { class: 'repo-name' }, `@${github.login}`), h('div', { class: 'sub' }, github.active ? 'Git uses this account for https://github.com remotes while git-workflow is unlocked.' : 'Linked, but the token could not be read. Link again.')),
          button('Unlink', {
            kind: 'danger',
            onClick: async () => {
              try {
                this.#account = await call('github.unlink');
                toast('success', 'GitHub unlinked. The token was deleted from this computer.', { detail: 'You can also revoke it on GitHub under Settings → Applications.' });
                this.#draw();
              } catch (error) {
                say(note, error);
              }
            },
          }),
        ),
        note,
      );
    }
    if (this.#linking) return this.#section(title, 'github', description, this.#linkingPanel());
    const clientId = h('input', { type: 'text', value: github.clientId ?? '', spellcheck: 'false', autocapitalize: 'off', placeholder: 'e.g. Ov23liAbCdEf123456' });
    const note = message();
    const save = h('button', { type: 'submit', class: 'btn' }, 'Save');
    const link = button('Link GitHub account', { kind: 'primary', iconName: 'github', disabled: !github.clientId, onClick: () => this.#startLink(note) });
    clientId.addEventListener('input', () => (link.disabled = !clientId.value.trim() || clientId.value.trim() !== (this.#account.github.clientId ?? '')));
    const form = localForm(
      async () => {
        try {
          this.#account = await call('github.setClient', { clientId: clientId.value.trim() || null });
          say(note, clientId.value.trim() ? 'Client ID saved.' : 'Client ID removed.', 'success');
          link.disabled = !this.#account.github.clientId;
        } catch (error) {
          say(note, error);
        }
      },
      h('div', { class: 'settings-inline' }, h('label', { class: 'field grow' }, 'OAuth app client ID', clientId), save),
      h('p', { class: 'settings-help' }, 'Create an OAuth app on GitHub (Settings → Developer settings → OAuth Apps), check “Enable Device Flow”, and paste its client ID here. No client secret is needed.'),
      h('div', { class: 'settings-actions' }, note, link),
    );
    return this.#section(title, 'github', description, form);
  }

  async #startLink(note) {
    try {
      this.#linking = await call('github.linkStart');
    } catch (error) {
      say(note, error);
      return;
    }
    this.#draw();
    try {
      this.#account = await call('github.linkWait');
      this.#linking = null;
      toast('success', `Linked GitHub as @${this.#account.github.login}.`);
    } catch (error) {
      if (!this.#linking) return;
      this.#linking = null;
      this.#draw();
      const fresh = this.#body.querySelector('.settings-section:last-child .auth-message');
      if (fresh) say(fresh, error);
      return;
    }
    this.#draw();
  }

  #linkingPanel() {
    const { userCode } = this.#linking;
    return h(
      'div',
      { class: 'device-code' },
      h('div', { class: 'device-steps' }, h('div', {}, '1. Copy this code'), h('div', { class: 'device-code-value', title: 'One-time code' }, userCode), h('div', {}, '2. Enter it on github.com/login/device and approve git-workflow.')),
      h(
        'div',
        { class: 'settings-actions' },
        h('span', { class: 'sub grow' }, icon('refresh', 'spin'), ' Waiting for GitHub…'),
        button('Cancel', {
          onClick: async () => {
            this.#linking = null;
            await call('github.linkCancel').catch(() => {});
            this.#draw();
          },
        }),
        button('Copy code and open GitHub', { kind: 'primary', iconName: 'external', onClick: () => call('github.openVerification').catch((error) => this.#app.error(error)) }),
      ),
    );
  }
}
