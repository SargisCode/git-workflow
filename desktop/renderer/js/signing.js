import { call } from './api.js';
import { h, icon, replace } from './dom.js';
import { confirm, dialog, showError } from './ui.js';

const FORMATS = [
  { value: 'ssh', label: 'SSH key', detail: 'Uses an SSH key you may already have, for example the one you push with.' },
  { value: 'openpgp', label: 'GPG (OpenPGP)', detail: 'Uses a GPG key from your keyring. Needs GnuPG installed.' },
  { value: 'x509', label: 'X.509 (S/MIME)', detail: 'Uses a certificate through gpgsm. Mostly used in companies.' },
];

function describe(entry, fallback) {
  if (!entry) return fallback;
  return `${entry.value} (${entry.scope === 'local' ? 'this repository' : entry.scope === 'global' ? 'all your repositories' : entry.scope})`;
}

export function signatureBadge(sha) {
  const node = h('span', { class: 'signature' });
  call('verifySignature', { sha })
    .then((result) => {
      if (result.state === 'none') return;
      const who = result.signer ? ` · ${result.signer}` : result.key ? ` · key ${result.key}` : '';
      const tone = { good: 'green', warn: 'amber', bad: 'red', unknown: '' }[result.state];
      replace(node, h('span', { class: `tag ${tone}`, title: `${result.label}${who}` }, icon(result.state === 'good' ? 'check' : result.state === 'bad' ? 'alert' : 'lock'), result.state === 'good' ? 'Signed' : result.label));
    })
    .catch(() => {});
  return node;
}

export class SigningDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open() {
    let status;
    try {
      status = await call('signingStatus');
    } catch (error) {
      return showError(error);
    }
    let format = status.formatScope ? status.format : status.available.openpgp.length ? 'openpgp' : 'ssh';
    const keyInput = h('input', { type: 'text', value: status.key?.value ?? '', placeholder: 'Choose below or paste a key', spellcheck: 'false', 'aria-label': 'Signing key' });
    const suggestions = h('div', { class: 'signing-keys' });
    const signCommits = h('input', { type: 'checkbox', checked: status.signCommits ? status.signCommits.value === 'true' : true });
    const signTags = h('input', { type: 'checkbox', checked: status.signTags?.value === 'true' });
    const formats = h('div', { class: 'choice-list' });
    const drawKeys = () => {
      const keys = format === 'ssh' ? status.available.ssh : format === 'openpgp' ? status.available.openpgp : [];
      replace(
        suggestions,
        keys.length
          ? keys.map((key) => h('button', { type: 'button', class: `btn small${keyInput.value === key.id ? ' primary' : ''}`, onClick: () => ((keyInput.value = key.id), drawKeys(), keyInput.dispatchEvent(new Event('input', { bubbles: true }))) }, icon('key'), key.label))
          : h('span', { class: 'muted' }, format === 'ssh' ? 'No public keys found in ~/.ssh. Paste a public key, or the path to a .pub file.' : format === 'openpgp' ? 'No GPG secret keys found (or GnuPG is not installed). Paste a key ID.' : 'Paste the certificate ID.'),
      );
    };
    const drawFormats = () => {
      replace(
        formats,
        FORMATS.map((entry) =>
          h(
            'label',
            { class: `choice-card${entry.value === format ? ' selected' : ''}` },
            h('input', { type: 'radio', name: 'signing-format', checked: entry.value === format, onChange: () => ((format = entry.value), drawFormats(), drawKeys()) }),
            h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, entry.label), h('div', { class: 'list-meta' }, entry.detail)),
          ),
        ),
      );
    };
    drawFormats();
    drawKeys();
    const current = h(
      'dl',
      { class: 'meta-grid' },
      h('dt', {}, 'Signing'), h('dd', {}, status.signCommits?.value === 'true' ? `on for commits (${describe(status.signCommits)})` : 'off for commits'),
      h('dt', {}, 'Key'), h('dd', { class: 'mono' }, describe(status.key, 'none set')),
      h('dt', {}, 'Format'), h('dd', {}, describe(status.formatScope ? { value: status.format, scope: status.formatScope } : null, 'openpgp (Git’s default)')),
    );
    const choice = await dialog({
      title: 'Commit signing',
      description: 'A signature proves a commit was made by you and not changed afterwards. Hosts such as GitHub show signed commits as “Verified”. These settings are saved for this repository only.',
      wide: true,
      body: [
        current,
        formats,
        h('label', { class: 'field' }, 'Signing key', keyInput),
        suggestions,
        h('label', { class: 'check' }, signCommits, h('span', {}, 'Sign every new commit in this repository')),
        h('label', { class: 'check' }, signTags, h('span', {}, 'Sign new annotated tags too')),
        h('div', { class: 'field-note' }, icon('info'), 'Your key stays where it is: Git only stores which key to use. Signing may ask for your key’s passphrase.'),
      ],
      actions: [
        status.signCommits?.value === 'true' || status.signTags?.value === 'true' ? { label: 'Turn off signing', kind: 'ghost', value: () => 'off' } : null,
        { label: 'Cancel', value: () => null },
        { label: 'Save', primary: true, disabled: () => !keyInput.value.trim(), value: () => 'save' },
      ].filter(Boolean),
    });
    if (choice === 'off') {
      const ok = await confirm({ title: 'Turn off signing for this repository?', description: 'commit.gpgsign and tag.gpgsign are set to false in this repository’s Git config. Existing signed commits stay signed. Your key and global settings are not changed.', confirmLabel: 'Turn off' });
      if (ok) await this.#app.act(() => call('signingDisable'), 'Signing turned off.');
      return;
    }
    if (choice !== 'save') return;
    const settings = { format, key: keyInput.value.trim(), signCommits: signCommits.checked, signTags: signTags.checked };
    const ok = await confirm({
      title: 'Save these signing settings?',
      description: `This repository’s Git config (.git/config) is changed: gpg.format = ${settings.format}, user.signingkey = ${settings.key}, commit.gpgsign = ${settings.signCommits}, tag.gpgsign = ${settings.signTags}. Nothing else is changed.`,
      confirmLabel: 'Save settings',
    });
    if (ok) await this.#app.act(() => call('signingConfigure', settings), 'Signing settings saved.');
  }
}
