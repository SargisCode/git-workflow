import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../staging/directory.js';
import { ConfigError, UsageError, WorkflowError } from '../utils/errors.js';

export const USERNAME_MAX = 64;
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 256;
export const AUTO_LOCK_CHOICES = Object.freeze([5, 15, 30, 60]);
export const DEFAULT_KDF = Object.freeze({ N: 2 ** 16, r: 8, p: 1, keyLength: 64 });
export const LOCKOUT = Object.freeze({ freeAttempts: 5, baseMs: 30_000, maxMs: 15 * 60_000 });

const USERNAME = /^[\p{L}\p{N}._@-]+$/u;
const SALT_BYTES = 16;

export class AuthError extends WorkflowError {
  constructor(message, { retryAfterMs = 0, hint } = {}) {
    super(message, { hint });
    this.name = 'AuthError';
    this.retryAfterMs = retryAfterMs;
  }
}

function derive(password, salt, { N, r, p, keyLength }) {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, keyLength, { N, r, p, maxmem: 256 * N * r }, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

function weaker(stored, wanted) {
  return stored.N < wanted.N || stored.r < wanted.r || stored.p < wanted.p || stored.keyLength < wanted.keyLength;
}

export function normalizeUsername(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new UsageError('Enter a username.');
  if ([...name].length > USERNAME_MAX) throw new UsageError(`A username has at most ${USERNAME_MAX} characters.`);
  if (!USERNAME.test(name)) throw new UsageError('A username may contain letters, digits, ".", "_", "-" and "@", without spaces.');
  return name;
}

export function passwordProblems(password, username = '') {
  if (typeof password !== 'string') return ['Enter a password.'];
  const length = [...password].length;
  const problems = [];
  if (length < PASSWORD_MIN) problems.push(`Use at least ${PASSWORD_MIN} characters.`);
  if (length > PASSWORD_MAX) problems.push(`Use at most ${PASSWORD_MAX} characters.`);
  if (length > 0 && new Set(password).size === 1) problems.push('Do not repeat a single character.');
  if (username.length >= 3 && password.toLowerCase().includes(username.toLowerCase())) problems.push('Do not include your username.');
  return problems;
}

function checkPassword(password, username) {
  const problems = passwordProblems(password, username);
  if (problems.length) throw new UsageError(problems[0], { hint: problems.slice(1).join(' ') || undefined });
}

function validRecord(data) {
  const password = data?.password;
  return (
    data?.version === 1 &&
    typeof data.username === 'string' &&
    password?.algorithm === 'scrypt' &&
    [password.N, password.r, password.p, password.keyLength].every(Number.isInteger) &&
    typeof password.salt === 'string' &&
    typeof password.hash === 'string' &&
    Number.isInteger(data.failures) &&
    Number.isFinite(data.lockedUntil)
  );
}

export class AccountStore {
  #file;
  #kdf;
  #now;

  constructor({ file, kdf = DEFAULT_KDF, now = Date.now }) {
    this.#file = file;
    this.#kdf = kdf;
    this.#now = now;
  }

  get file() {
    return this.#file;
  }

  exists() {
    return existsSync(this.#file);
  }

  profile() {
    const data = this.#read();
    return {
      username: data.username,
      createdAt: data.createdAt,
      lastSignIn: data.lastSignIn ?? null,
      autoLockMinutes: data.autoLockMinutes,
      touchId: data.touchId === true,
      github: { clientId: data.github?.clientId ?? null, login: data.github?.login ?? null },
    };
  }

  retryAfterMs() {
    if (!this.exists()) return 0;
    return Math.max(0, this.#read().lockedUntil - this.#now());
  }

  async create({ username, password }) {
    if (this.exists()) throw new UsageError('An account already exists on this computer.');
    const name = normalizeUsername(username);
    checkPassword(password, name);
    const now = new Date(this.#now()).toISOString();
    this.#write({
      version: 1,
      username: name,
      password: await this.#hash(password),
      createdAt: now,
      lastSignIn: now,
      autoLockMinutes: 15,
      touchId: false,
      failures: 0,
      lockedUntil: 0,
      github: { clientId: null, login: null },
    });
    return this.profile();
  }

  async verify({ username, password }) {
    const data = this.#read();
    const wait = data.lockedUntil - this.#now();
    if (wait > 0) throw this.#lockedError(wait);
    const given = typeof password === 'string' ? password.slice(0, PASSWORD_MAX * 4) : '';
    const stored = data.password;
    const key = await derive(given, Buffer.from(stored.salt, 'base64'), stored);
    const expected = Buffer.from(stored.hash, 'base64');
    const passwordOk = key.length === expected.length && timingSafeEqual(key, expected);
    const nameOk = typeof username === 'string' && username.trim().toLowerCase() === data.username.toLowerCase();
    if (!passwordOk || !nameOk) {
      data.failures += 1;
      const over = data.failures - LOCKOUT.freeAttempts;
      data.lockedUntil = over >= 0 ? this.#now() + Math.min(LOCKOUT.baseMs * 2 ** over, LOCKOUT.maxMs) : 0;
      this.#write(data);
      const left = LOCKOUT.freeAttempts - data.failures;
      if (data.lockedUntil) throw this.#lockedError(data.lockedUntil - this.#now(), 'Wrong username or password.');
      throw new AuthError('Wrong username or password.', { hint: left <= 2 ? `${left} more attempt${left === 1 ? '' : 's'} before sign-in is paused.` : undefined });
    }
    data.failures = 0;
    data.lockedUntil = 0;
    data.lastSignIn = new Date(this.#now()).toISOString();
    if (weaker(stored, this.#kdf)) data.password = await this.#hash(given);
    this.#write(data);
    return this.profile();
  }

  async changePassword({ username, current, next }) {
    const profile = await this.verify({ username: username ?? this.#read().username, password: current });
    checkPassword(next, profile.username);
    if (next === current) throw new UsageError('Choose a password different from the current one.');
    const data = this.#read();
    data.password = await this.#hash(next);
    this.#write(data);
    return this.profile();
  }

  setAutoLock(minutes) {
    if (!AUTO_LOCK_CHOICES.includes(minutes)) throw new UsageError(`Choose ${AUTO_LOCK_CHOICES.join(', ')} minutes.`);
    return this.#update((data) => (data.autoLockMinutes = minutes));
  }

  setTouchId(enabled) {
    return this.#update((data) => (data.touchId = enabled === true));
  }

  setGitHub({ clientId, login }) {
    return this.#update((data) => {
      data.github = {
        clientId: clientId === undefined ? data.github?.clientId ?? null : clientId,
        login: login === undefined ? data.github?.login ?? null : login,
      };
    });
  }

  reset() {
    rmSync(this.#file, { force: true });
  }

  #lockedError(wait, prefix) {
    const seconds = Math.ceil(wait / 1000);
    const human = seconds >= 90 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`;
    return new AuthError(prefix ? `${prefix} Sign-in is paused for ${human}.` : `Too many failed attempts. Try again in ${human}.`, { retryAfterMs: wait });
  }

  async #hash(password) {
    const salt = randomBytes(SALT_BYTES);
    const key = await derive(password, salt, this.#kdf);
    return { algorithm: 'scrypt', ...this.#kdf, salt: salt.toString('base64'), hash: key.toString('base64') };
  }

  #update(change) {
    const data = this.#read();
    change(data);
    this.#write(data);
    return this.profile();
  }

  #read() {
    let text;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') throw new UsageError('No account exists on this computer yet.');
      throw error;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ConfigError(`The account file is damaged: ${this.#file}`, { hint: 'Reset the account to create a new one.' });
    }
    if (!validRecord(data)) throw new ConfigError(`The account file is damaged: ${this.#file}`, { hint: 'Reset the account to create a new one.' });
    return data;
  }

  #write(data) {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    writeAtomic(this.#file, `${JSON.stringify(data, null, 2)}\n`);
  }
}
