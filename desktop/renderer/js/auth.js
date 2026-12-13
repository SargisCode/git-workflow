import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';

const REASONS = {
  idle: 'git-workflow locked itself after a period of inactivity.',
  sleep: 'git-workflow locked itself when the computer went to sleep.',
  screen: 'git-workflow locked itself when the screen was locked.',
  manual: 'git-workflow is locked.',
};

const STRENGTH = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'];

export function passwordStrength(password, min) {
  if ([...password].length < min) return 0;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((pattern) => pattern.test(password)).length;
  let score = 1;
  if (password.length >= 14) score += 1;
  if (classes >= 3) score += 1;
  if (password.length >= 18 || (classes === 4 && password.length >= 12)) score += 1;
  return Math.min(score, 4);
}

export function passwordInput({ autocomplete, placeholder } = {}) {
  const input = h('input', { type: 'password', autocomplete, placeholder, spellcheck: 'false', autocapitalize: 'off', maxlength: '256' });
  const caps = h('div', { class: 'caps-warning', hidden: true }, icon('alert'), 'Caps Lock is on');
  const toggle = h(
    'button',
    {
      type: 'button',
      class: 'reveal-toggle',
      title: 'Show password',
      tabindex: '-1',
      onClick: () => {
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        toggle.title = show ? 'Hide password' : 'Show password';
        replace(toggle, icon(show ? 'eyeOff' : 'eye'));
        input.focus();
      },
    },
    icon('eye'),
  );
  const checkCaps = (event) => (caps.hidden = !event.getModifierState?.('CapsLock'));
  input.addEventListener('keydown', checkCaps);
  input.addEventListener('keyup', checkCaps);
  input.addEventListener('blur', () => (caps.hidden = true));
  return { input, node: h('div', { class: 'password-wrap' }, input, toggle), caps };
}

export class AuthScreen {
  #root;
  #onUnlock;
  #status = null;
  #timer = null;

  constructor(root, onUnlock) {
    this.#root = root;
    this.#onUnlock = onUnlock;
  }

  get visible() {
    return !this.#root.hidden;
  }

  show(status, { reason } = {}) {
    this.#status = status;
    this.#root.hidden = false;
    if (status.damaged) return this.#damaged(status.damaged);
    if (!status.hasAccount) return this.#setup();
    return this.#signIn(reason ? REASONS[reason] ?? REASONS.manual : null);
  }

  hide() {
    clearInterval(this.#timer);
    this.#root.hidden = true;
    replace(this.#root);
  }

  #frame(title, subtitle, ...children) {
    replace(
      this.#root,
      h(
        'div',
        { class: 'auth-shell' },
        h('div', { class: 'auth-drag' }),
        h(
          'div',
          { class: 'auth-showcase', 'aria-hidden': 'true' },
          h('div', { class: 'auth-brand' }, icon('logo', 'logo'), h('span', {}, 'git-workflow')),
          h('div', { class: 'showcase-copy' }, h('h2', {}, 'Every repository, one calm workspace.'), h('p', {}, 'Commit with conventional messages, see how branches relate, and keep the repositories of an application side by side.')),
          h(
            'ul',
            { class: 'showcase-points' },
            [
              ['branch', 'A branch graph that shows where work came from'],
              ['apps', 'Groups for the frontend, API and admin of one app'],
              ['lock', 'Locked behind a password on this computer'],
            ].map(([name, text]) => h('li', {}, icon(name), h('span', {}, text))),
          ),
        ),
        h(
          'div',
          { class: 'auth-card' },
          h('div', { class: 'auth-brand' }, icon('logo', 'logo'), h('span', {}, 'git-workflow')),
          h('h1', {}, title),
          subtitle ? h('p', { class: 'auth-sub' }, subtitle) : null,
          ...children,
        ),
      ),
    );
    this.#root.querySelector('input:not([disabled])')?.focus();
  }

  #message() {
    return h('div', { class: 'auth-message', role: 'alert', hidden: true });
  }

  #say(node, error, tone = 'error') {
    if (!error) {
      node.hidden = true;
      return;
    }
    replace(node, icon(tone === 'error' ? 'alert' : 'info'), h('div', {}, h('div', {}, error.message ?? error), error.hint ? h('div', { class: 'auth-hint' }, error.hint) : null));
    node.className = `auth-message ${tone}`;
    node.hidden = false;
  }

  #form(onSubmit, ...children) {
    return h(
      'form',
      {
        class: 'auth-form',
        novalidate: true,
        onSubmit: (event) => {
          event.preventDefault();
          onSubmit();
        },
      },
      ...children,
    );
  }

  async #run(submit, message, task) {
    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = 'Checking…';
    try {
      const status = await task();
      this.#status = status;
      if (status.unlocked) {
        this.hide();
        await this.#onUnlock(status);
      }
    } catch (error) {
      this.#say(message, error);
      if (error.retryAfterMs) this.#countdown(submit, label, message, error.retryAfterMs);
      return false;
    } finally {
      if (!this.#timer) {
        submit.disabled = false;
        submit.textContent = label;
      }
    }
    return true;
  }

  #countdown(submit, label, message, ms) {
    clearInterval(this.#timer);
    const until = Date.now() + ms;
    const tick = () => {
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(this.#timer);
        this.#timer = null;
        submit.disabled = false;
        submit.textContent = label;
        this.#say(message, null);
        return;
      }
      submit.disabled = true;
      submit.textContent = left >= 90 ? `Try again in ${Math.ceil(left / 60)} min` : `Try again in ${left}s`;
    };
    tick();
    this.#timer = setInterval(tick, 1000);
  }

  #setup() {
    const min = this.#status.passwordMin;
    const username = h('input', { type: 'text', autocomplete: 'username', spellcheck: 'false', autocapitalize: 'off', maxlength: '64', placeholder: 'Letters, digits, . _ - @' });
    const password = passwordInput({ autocomplete: 'new-password', placeholder: `At least ${min} characters` });
    const confirm = passwordInput({ autocomplete: 'new-password' });
    const meter = h('div', { class: 'strength' }, h('div', { class: 'strength-bar' }, [1, 2, 3, 4].map(() => h('span'))), h('span', { class: 'strength-label' }, ''));
    const rules = h('ul', { class: 'auth-rules' });
    const message = this.#message();
    const submit = h('button', { type: 'submit', class: 'btn primary auth-submit' }, 'Create account');
    const check = () => {
      const value = password.input.value;
      const name = username.value;
      const score = value ? passwordStrength(value, min) : -1;
      meter.dataset.score = String(score);
      meter.querySelector('.strength-label').textContent = value ? STRENGTH[Math.max(score, 0)] : '';
      const items = [
        [`At least ${min} characters`, [...value].length >= min],
        ['Not your username', !(name.trim().length >= 3 && value.toLowerCase().includes(name.trim().toLowerCase()))],
        ['Both passwords match', value.length > 0 && value === confirm.input.value],
      ];
      replace(rules, items.map(([text, ok]) => h('li', { class: ok ? 'ok' : '' }, icon(ok ? 'check' : 'dotSmall'), text)));
      submit.disabled = !name.trim() || items.some(([, ok]) => !ok);
    };
    for (const input of [username, password.input, confirm.input]) input.addEventListener('input', check);
    const form = this.#form(
      () => !submit.disabled && this.#run(submit, message, () => call('auth.setup', { username: username.value, password: password.input.value })),
      h('label', { class: 'field' }, 'Username', username),
      h('label', { class: 'field' }, 'Password', password.node, password.caps, meter),
      h('label', { class: 'field' }, 'Confirm password', confirm.node, confirm.caps),
      rules,
      message,
      submit,
    );
    this.#frame(
      'Create your account',
      'This account protects git-workflow on this computer. Your password is never stored: only a salted scrypt hash is kept, in the app’s private folder.',
      form,
      h('p', { class: 'auth-foot' }, icon('info'), 'There is no password recovery. If you forget it, you can reset the account, which also unlinks GitHub; groups and repository settings are kept.'),
    );
    check();
  }

  #signIn(reason) {
    const status = this.#status;
    const username = h('input', { type: 'text', autocomplete: 'username', spellcheck: 'false', autocapitalize: 'off', maxlength: '64', value: status.username ?? '' });
    const password = passwordInput({ autocomplete: 'current-password' });
    const message = this.#message();
    const submit = h('button', { type: 'submit', class: 'btn primary auth-submit' }, 'Sign in');
    const signIn = async () => {
      if (submit.disabled) return;
      if (!username.value.trim() || !password.input.value) return this.#say(message, { message: 'Enter your username and password.' });
      const ok = await this.#run(submit, message, () => call('auth.signIn', { username: username.value, password: password.input.value }));
      if (!ok) {
        password.input.value = '';
        password.input.focus();
      }
    };
    const touch = status.touchId
      ? button('Unlock with Touch ID', {
          kind: 'auth-alt',
          iconName: 'fingerprint',
          onClick: () => this.#run(submit, message, () => call('auth.touchId')),
        })
      : null;
    const form = this.#form(
      signIn,
      reason ? h('div', { class: 'auth-message info' }, icon('lock'), h('div', {}, reason)) : null,
      h('label', { class: 'field' }, 'Username', username),
      h('label', { class: 'field' }, 'Password', password.node, password.caps),
      message,
      submit,
      touch,
    );
    this.#frame(status.username ? `Welcome back, ${status.username}` : 'Sign in', 'Sign in to open your repositories and groups.', form, h('button', { type: 'button', class: 'link-button', onClick: () => this.#resetConfirm() }, 'Forgot your password?'));
    if (status.username) password.input.focus();
    if (status.retryAfterMs > 0) this.#countdown(submit, 'Sign in', message, status.retryAfterMs);
  }

  #resetConfirm() {
    clearInterval(this.#timer);
    this.#timer = null;
    const understood = h('input', { type: 'checkbox' });
    const message = this.#message();
    const submit = h('button', { type: 'submit', class: 'btn danger filled auth-submit', disabled: true }, 'Reset account');
    understood.addEventListener('change', () => (submit.disabled = !understood.checked));
    const form = this.#form(
      () =>
        understood.checked &&
        call('auth.reset').then(
          (status) => this.show(status),
          (error) => this.#say(message, error),
        ),
      h(
        'ul',
        { class: 'auth-list' },
        h('li', {}, 'Your account and password are deleted, and you create a new one.'),
        h('li', {}, 'A linked GitHub account is unlinked and its token is deleted from this computer.'),
        h('li', {}, 'Groups, registrations and your repositories are not changed.'),
      ),
      h('label', { class: 'check' }, understood, 'I understand this cannot be undone'),
      message,
      submit,
    );
    this.#frame('Reset the account?', 'Passwords are never stored, so a forgotten one cannot be recovered.', form, h('button', { type: 'button', class: 'link-button', onClick: () => this.show(this.#status) }, 'Back to sign in'));
  }

  #damaged(problem) {
    this.#frame(
      'The account file is damaged',
      problem.message,
      h('div', { class: 'auth-form' }, problem.hint ? h('p', { class: 'auth-hint' }, problem.hint) : null, button('Reset account…', { kind: 'danger filled auth-submit', onClick: () => this.#resetConfirm() })),
    );
  }
}
