import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const FORMATS = new Set(['openpgp', 'ssh', 'x509']);
const KEYS = ['gpg.format', 'user.signingkey', 'commit.gpgsign', 'tag.gpgsign', 'gpg.ssh.allowedSignersFile'];
const FIELD = '\x1f';

export const VERDICTS = Object.freeze({
  G: { state: 'good', label: 'Verified signature' },
  U: { state: 'good', label: 'Good signature, key not fully trusted' },
  X: { state: 'warn', label: 'Good signature that has expired' },
  Y: { state: 'warn', label: 'Good signature from an expired key' },
  R: { state: 'bad', label: 'Signed with a revoked key' },
  B: { state: 'bad', label: 'Bad signature' },
  E: { state: 'unknown', label: 'Signed, but the key is not known here' },
  N: { state: 'none', label: 'Not signed' },
});

function run(binary, args) {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout));
  });
}

export class SigningService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #read(key) {
    const result = await this.#git.run(['config', '--show-scope', '--get', key]);
    if (result.code !== 0) return null;
    const line = result.stdout.replace(/\n$/, '');
    const tab = line.indexOf('\t');
    return tab === -1 ? { scope: 'unknown', value: line } : { scope: line.slice(0, tab), value: line.slice(tab + 1) };
  }

  async #sshKeys() {
    const folder = path.join(os.homedir(), '.ssh');
    if (!existsSync(folder)) return [];
    try {
      return readdirSync(folder)
        .filter((name) => name.endsWith('.pub'))
        .sort()
        .map((name) => ({ id: path.join(folder, name), label: name }));
    } catch {
      return [];
    }
  }

  async #gpgKeys() {
    const out = await run('gpg', ['--list-secret-keys', '--with-colons']);
    if (!out) return [];
    const keys = [];
    let current = null;
    for (const line of out.split('\n')) {
      const fields = line.split(':');
      if (fields[0] === 'sec') {
        current = { id: fields[4], label: fields[4] };
        keys.push(current);
      } else if (fields[0] === 'uid' && current && current.label === current.id) {
        current.label = `${fields[9]} (${current.id.slice(-8)})`;
      }
    }
    return keys;
  }

  async status() {
    const values = {};
    for (const key of KEYS) values[key] = await this.#read(key);
    const format = values['gpg.format']?.value ?? 'openpgp';
    return {
      format: FORMATS.has(format) ? format : 'openpgp',
      key: values['user.signingkey'],
      signCommits: values['commit.gpgsign'],
      signTags: values['tag.gpgsign'],
      allowedSigners: values['gpg.ssh.allowedSignersFile'],
      formatScope: values['gpg.format']?.scope ?? null,
      available: { ssh: await this.#sshKeys(), openpgp: await this.#gpgKeys() },
    };
  }

  async configure({ format, key, signCommits = true, signTags = false } = {}) {
    if (!FORMATS.has(format)) throw new UsageError('Choose OpenPGP, SSH or X.509.');
    if (typeof key !== 'string' || !key.trim() || /[\0\r\n]/.test(key) || key.length > 2000) throw new UsageError('Choose a signing key.');
    const value = key.trim();
    if (value.startsWith('-')) throw new UsageError('Choose a signing key.');
    if (format === 'ssh' && !/^(ssh-|ecdsa-|sk-)/.test(value) && !(path.isAbsolute(value) && existsSync(value))) throw new UsageError('For SSH signing, choose a public key file or paste a public key.');
    const set = (name, setting) => this.#git.output(['config', '--local', name, setting]);
    await set('gpg.format', format);
    await set('user.signingkey', value);
    await set('commit.gpgsign', signCommits ? 'true' : 'false');
    await set('tag.gpgsign', signTags ? 'true' : 'false');
    return this.status();
  }

  async disable() {
    await this.#git.output(['config', '--local', 'commit.gpgsign', 'false']);
    await this.#git.output(['config', '--local', 'tag.gpgsign', 'false']);
    return this.status();
  }

  async verify(sha) {
    if (typeof sha !== 'string' || !FULL_SHA.test(sha)) throw new UsageError('Choose a commit.');
    const out = await this.#git.output(['log', '-1', `--format=%G?${FIELD}%GS${FIELD}%GK${FIELD}%GF`, sha, '--'], { trim: false });
    const [code, signer, key, fingerprint] = out.replace(/\n$/, '').split(FIELD);
    const verdict = VERDICTS[code] ?? VERDICTS.E;
    return { sha, code, ...verdict, signer: signer || null, key: key || null, fingerprint: fingerprint || null };
  }
}
