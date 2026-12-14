import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { AccountStore, AUTO_LOCK_CHOICES, AuthError, DEFAULT_KDF, PASSWORD_MIN } from '../src/app/account.js';
import { GitCredentialBridge } from '../src/app/credentials.js';
import { GitHubDeviceFlow, listGitHubRepositories, normalizeClientId } from '../src/app/github.js';
import { writeAtomic } from '../src/staging/directory.js';
import { UsageError, WorkflowError } from '../src/utils/errors.js';

const IDLE_CHECK_MS = 20_000;

export class TokenVault {
  #file;
  #safeStorage;

  constructor({ file, safeStorage }) {
    this.#file = file;
    this.#safeStorage = safeStorage;
  }

  get stored() {
    return existsSync(this.#file);
  }

  async available() {
    try {
      return await this.#safeStorage.isAsyncEncryptionAvailable();
    } catch {
      return false;
    }
  }

  async save(token) {
    if (!(await this.available())) throw new WorkflowError('This system offers no secure storage for the GitHub token, so it was not saved.');
    writeAtomic(this.#file, (await this.#safeStorage.encryptStringAsync(token)).toString('base64'));
  }

  async load() {
    if (!this.stored || !(await this.available())) return null;
    try {
      const { result, shouldReEncrypt } = await this.#safeStorage.decryptStringAsync(Buffer.from(readFileSync(this.#file, 'utf8'), 'base64'));
      if (shouldReEncrypt) await this.save(result);
      return result;
    } catch {
      return null;
    }
  }

  clear() {
    rmSync(this.#file, { force: true });
  }
}

export class AuthController {
  #account;
  #vault;
  #bridge;
  #systemPreferences;
  #powerMonitor;
  #fetch;
  #onLock;
  #unlocked = false;
  #idleTimer = null;
  #link = null;

  constructor({ dataDir, env, safeStorage, systemPreferences, powerMonitor, fetch, onLock, kdf = DEFAULT_KDF }) {
    this.#account = new AccountStore({ file: path.join(dataDir, 'account.json'), kdf });
    this.#vault = new TokenVault({ file: path.join(dataDir, 'github-token.bin'), safeStorage });
    this.#bridge = new GitCredentialBridge({ env });
    this.#systemPreferences = systemPreferences;
    this.#powerMonitor = powerMonitor;
    this.#fetch = fetch;
    this.#onLock = onLock;
    for (const event of ['suspend', 'lock-screen']) powerMonitor?.on(event, () => this.lock(event === 'suspend' ? 'sleep' : 'screen'));
  }

  get unlocked() {
    return this.#unlocked;
  }

  status() {
    const hasAccount = this.#account.exists();
    let profile = null;
    let damaged = null;
    if (hasAccount) {
      try {
        profile = this.#account.profile();
      } catch (error) {
        damaged = { message: error.message, hint: error.hint ?? null };
      }
    }
    return {
      hasAccount,
      damaged,
      unlocked: this.#unlocked,
      username: profile?.username ?? null,
      retryAfterMs: profile ? this.#account.retryAfterMs() : 0,
      touchId: Boolean(profile?.touchId && this.#touchIdAvailable()),
      passwordMin: PASSWORD_MIN,
    };
  }

  async account() {
    this.#requireUnlocked();
    const profile = this.#account.profile();
    return {
      ...profile,
      autoLockChoices: AUTO_LOCK_CHOICES,
      touchIdAvailable: this.#touchIdAvailable(),
      secureStorage: await this.#vault.available(),
      github: { ...profile.github, linked: Boolean(profile.github.login && this.#vault.stored), active: this.#bridge.active },
    };
  }

  async setup({ username, password }) {
    if (this.#account.exists()) throw new UsageError('An account already exists on this computer.');
    await this.#account.create({ username, password });
    await this.#unlock();
    return this.status();
  }

  async signIn({ username, password }) {
    if (this.#unlocked) return this.status();
    await this.#account.verify({ username, password });
    await this.#unlock();
    return this.status();
  }

  async touchId() {
    if (!this.status().touchId) throw new UsageError('Touch ID is not set up for this account.');
    try {
      await this.#systemPreferences.promptTouchID('unlock git-workflow');
    } catch {
      throw new AuthError('Touch ID did not confirm. Sign in with your password.');
    }
    await this.#unlock();
    return this.status();
  }

  lock(reason = 'manual') {
    const was = this.#unlocked;
    this.#unlocked = false;
    this.#bridge.disable();
    this.#cancelLink();
    clearInterval(this.#idleTimer);
    this.#idleTimer = null;
    if (was) this.#onLock?.(reason);
    return this.status();
  }

  reset() {
    if (this.#unlocked) throw new UsageError('Lock the app before resetting the account.');
    this.#vault.clear();
    this.#account.reset();
    return this.status();
  }

  async changePassword({ current, next }) {
    this.#requireUnlocked();
    await this.#account.changePassword({ current, next });
    return this.account();
  }

  setAutoLock({ minutes }) {
    this.#requireUnlocked();
    this.#account.setAutoLock(Number(minutes));
    this.#watchIdle();
    return this.account();
  }

  async setTouchId({ enabled, password }) {
    this.#requireUnlocked();
    if (enabled) {
      if (!this.#touchIdAvailable()) throw new UsageError('Touch ID is not available on this computer.');
      await this.#account.verify({ username: this.#account.profile().username, password });
    }
    this.#account.setTouchId(Boolean(enabled));
    return this.account();
  }

  setGitHubClient({ clientId }) {
    this.#requireUnlocked();
    this.#account.setGitHub({ clientId: clientId ? normalizeClientId(clientId) : null });
    return this.account();
  }

  async linkStart() {
    this.#requireUnlocked();
    if (!(await this.#vault.available())) throw new WorkflowError('This system offers no secure storage, so a GitHub token cannot be kept safely.');
    const { clientId } = this.#account.profile().github;
    if (!clientId) throw new UsageError('Enter the client ID of your GitHub OAuth app first.');
    this.#cancelLink();
    const flow = new GitHubDeviceFlow({ clientId, fetch: this.#fetch });
    const start = await flow.start();
    this.#link = { flow, start, controller: new AbortController() };
    return { userCode: start.userCode, verificationUrl: start.verificationUrl, expiresAt: start.expiresAt };
  }

  get pendingLink() {
    return this.#link ? { userCode: this.#link.start.userCode, verificationUrl: this.#link.start.verificationUrl } : null;
  }

  async linkWait() {
    this.#requireUnlocked();
    const link = this.#link;
    if (!link) throw new UsageError('Start linking GitHub first.');
    try {
      const { token } = await link.flow.wait(link.start, { signal: link.controller.signal });
      const user = await link.flow.user(token);
      if (!this.#unlocked || this.#link !== link) throw new WorkflowError('Linking GitHub was cancelled.');
      await this.#vault.save(token);
      this.#account.setGitHub({ login: user.login });
      this.#bridge.enable(token);
      return this.account();
    } finally {
      if (this.#link === link) this.#link = null;
    }
  }

  async githubRepositories() {
    this.#requireUnlocked();
    const token = this.#vault.stored ? await this.#vault.load() : null;
    if (!token) return { linked: false, repositories: [] };
    return { linked: true, login: this.#account.profile().github.login, repositories: await listGitHubRepositories({ token, fetch: this.#fetch }) };
  }

  async githubAccess() {
    this.#requireUnlocked();
    const token = this.#vault.stored ? await this.#vault.load() : null;
    return { token, login: token ? this.#account.profile().github.login : null, fetch: this.#fetch };
  }

  linkCancel() {
    this.#cancelLink();
    return true;
  }

  unlink() {
    this.#requireUnlocked();
    this.#bridge.disable();
    this.#vault.clear();
    this.#account.setGitHub({ login: null });
    return this.account();
  }

  shutdown() {
    this.#bridge.disable();
    this.#cancelLink();
    clearInterval(this.#idleTimer);
  }

  async #unlock() {
    this.#unlocked = true;
    const token = await this.#vault.load();
    if (token) {
      try {
        this.#bridge.enable(token);
      } catch {
        this.#bridge.disable();
      }
    }
    this.#watchIdle();
  }

  #watchIdle() {
    clearInterval(this.#idleTimer);
    if (!this.#powerMonitor) return;
    const minutes = this.#account.profile().autoLockMinutes;
    this.#idleTimer = setInterval(() => {
      if (this.#powerMonitor.getSystemIdleTime() >= minutes * 60) this.lock('idle');
    }, IDLE_CHECK_MS);
    this.#idleTimer.unref?.();
  }

  #cancelLink() {
    this.#link?.controller.abort();
    this.#link = null;
  }

  #touchIdAvailable() {
    try {
      return process.platform === 'darwin' && Boolean(this.#systemPreferences?.canPromptTouchID());
    } catch {
      return false;
    }
  }

  #requireUnlocked() {
    if (!this.#unlocked) throw new AuthError('git-workflow is locked. Sign in first.');
  }
}
