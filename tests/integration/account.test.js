import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountStore, LOCKOUT, passwordProblems } from '../../src/app/account.js';
import { CREDENTIAL_KEY, GitCredentialBridge } from '../../src/app/credentials.js';
import { GITHUB, GitHubDeviceFlow, normalizeClientId } from '../../src/app/github.js';
import { cleanupTemp, POSIX_MODES, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

const FAST = { N: 2 ** 10, r: 8, p: 1, keyLength: 64 };
const PASSWORD = 'correct horse battery';

function clock(start = 1_700_000_000_000) {
  const state = { now: start };
  return { now: () => state.now, advance: (ms) => (state.now += ms) };
}

function store(file = path.join(tempDir(), 'account.json'), options = {}) {
  return new AccountStore({ file, kdf: FAST, ...options });
}

describe('AccountStore', () => {
  it('stores only a salted scrypt hash, in a private file', async () => {
    const accounts = store();
    await accounts.create({ username: ' alex ', password: PASSWORD });
    const text = readFileSync(accounts.file, 'utf8');
    const data = JSON.parse(text);
    expect(text).not.toContain(PASSWORD);
    expect(data).toMatchObject({ version: 1, username: 'alex', failures: 0, password: { algorithm: 'scrypt', N: FAST.N, keyLength: 64 } });
    expect(Buffer.from(data.password.salt, 'base64')).toHaveLength(16);
    if (POSIX_MODES) expect(statSync(accounts.file).mode & 0o777).toBe(0o600);

    const other = store();
    await other.create({ username: 'alex', password: PASSWORD });
    expect(JSON.parse(readFileSync(other.file, 'utf8')).password.hash).not.toBe(data.password.hash);
  });

  it('refuses weak passwords, bad usernames and a second account', async () => {
    const accounts = store();
    await expect(accounts.create({ username: 'alex', password: 'short' })).rejects.toThrow('at least 10 characters');
    await expect(accounts.create({ username: 'alex', password: 'aaaaaaaaaaaa' })).rejects.toThrow('single character');
    await expect(accounts.create({ username: 'alexander', password: 'my-alexander-pw' })).rejects.toThrow('username');
    await expect(accounts.create({ username: 'two words', password: PASSWORD })).rejects.toThrow('without spaces');
    await expect(accounts.create({ username: '', password: PASSWORD })).rejects.toThrow('Enter a username');
    expect(accounts.exists()).toBe(false);
    await accounts.create({ username: 'alex', password: PASSWORD });
    await expect(accounts.create({ username: 'sam', password: PASSWORD })).rejects.toThrow('already exists');
    expect(passwordProblems('x'.repeat(257))).toContain('Use at most 256 characters.');
  });

  it('signs in with the right username (any case) and password only', async () => {
    const accounts = store();
    await accounts.create({ username: 'Alex', password: PASSWORD });
    await expect(accounts.verify({ username: 'alex', password: PASSWORD })).resolves.toMatchObject({ username: 'Alex' });
    await expect(accounts.verify({ username: 'alex', password: 'wrong password!' })).rejects.toThrow('Wrong username or password.');
    await expect(accounts.verify({ username: 'sam', password: PASSWORD })).rejects.toThrow('Wrong username or password.');
    await expect(accounts.verify({ username: 'alex', password: undefined })).rejects.toThrow('Wrong username or password.');
  });

  it('pauses sign-in after repeated failures, doubling the pause, and remembers it across restarts', async () => {
    const time = clock();
    const file = path.join(tempDir(), 'account.json');
    const accounts = store(file, { now: time.now });
    await accounts.create({ username: 'alex', password: PASSWORD });
    for (let attempt = 1; attempt < LOCKOUT.freeAttempts; attempt += 1) {
      await expect(accounts.verify({ username: 'alex', password: 'nope nope nope' })).rejects.toMatchObject({ retryAfterMs: 0 });
    }
    await expect(accounts.verify({ username: 'alex', password: 'nope nope nope' })).rejects.toMatchObject({ retryAfterMs: LOCKOUT.baseMs });

    const restarted = store(file, { now: time.now });
    expect(restarted.retryAfterMs()).toBe(LOCKOUT.baseMs);
    await expect(restarted.verify({ username: 'alex', password: PASSWORD })).rejects.toThrow('Too many failed attempts');

    time.advance(LOCKOUT.baseMs);
    await expect(restarted.verify({ username: 'alex', password: 'nope nope nope' })).rejects.toMatchObject({ retryAfterMs: LOCKOUT.baseMs * 2 });
    time.advance(LOCKOUT.baseMs * 2);
    await expect(restarted.verify({ username: 'alex', password: PASSWORD })).resolves.toMatchObject({ username: 'alex' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ failures: 0, lockedUntil: 0 });
  });

  it('caps the pause', async () => {
    const time = clock();
    const accounts = store(undefined, { now: time.now });
    await accounts.create({ username: 'alex', password: PASSWORD });
    let last = 0;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await accounts.verify({ username: 'alex', password: 'nope nope nope' });
      } catch (error) {
        last = error.retryAfterMs;
      }
      time.advance(last);
    }
    expect(last).toBe(LOCKOUT.maxMs);
  });

  it('changes the password only with the current one, and rehashes weaker records on sign-in', async () => {
    const file = path.join(tempDir(), 'account.json');
    const weak = new AccountStore({ file, kdf: { ...FAST, N: 2 ** 8 } });
    await weak.create({ username: 'alex', password: PASSWORD });
    const accounts = store(file);
    await accounts.verify({ username: 'alex', password: PASSWORD });
    expect(JSON.parse(readFileSync(file, 'utf8')).password.N).toBe(FAST.N);

    await expect(accounts.changePassword({ current: 'wrong password!', next: 'another good one' })).rejects.toThrow('Wrong username or password.');
    await expect(accounts.changePassword({ current: PASSWORD, next: PASSWORD })).rejects.toThrow('different');
    await accounts.changePassword({ current: PASSWORD, next: 'another good one' });
    await expect(accounts.verify({ username: 'alex', password: PASSWORD })).rejects.toThrow();
    await expect(accounts.verify({ username: 'alex', password: 'another good one' })).resolves.toBeTruthy();
  });

  it('keeps settings, reports a damaged file and resets', async () => {
    const accounts = store();
    await accounts.create({ username: 'alex', password: PASSWORD });
    expect(accounts.setAutoLock(30).autoLockMinutes).toBe(30);
    expect(() => accounts.setAutoLock(7)).toThrow('Choose');
    expect(accounts.setTouchId(true).touchId).toBe(true);
    expect(accounts.setGitHub({ clientId: 'Ov23liExample01' }).github).toEqual({ clientId: 'Ov23liExample01', login: null });
    expect(accounts.setGitHub({ login: 'octo' }).github).toEqual({ clientId: 'Ov23liExample01', login: 'octo' });

    writeFileSync(accounts.file, '{"version":1}');
    expect(() => accounts.profile()).toThrow('damaged');
    accounts.reset();
    expect(existsSync(accounts.file)).toBe(false);
  });
});

function fakeGitHub(script) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null });
    const answer = script(url, calls.length);
    return { ok: answer.status === undefined || answer.status < 400, status: answer.status ?? 200, json: async () => answer.body };
  };
  return { fetch, calls };
}

describe('GitHubDeviceFlow', () => {
  const now = () => 0;
  const noSleep = async () => {};

  it('validates the client ID', () => {
    expect(normalizeClientId(' Ov23liExample01 ')).toBe('Ov23liExample01');
    expect(() => normalizeClientId('x')).toThrow('client ID');
    expect(() => normalizeClientId('bad id with spaces')).toThrow('client ID');
  });

  it('starts, waits through pending and slow_down, and returns the token and account', async () => {
    const sleeps = [];
    const answers = [
      { body: { device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://evil.example/login', interval: 5, expires_in: 900 } },
      { body: { error: 'authorization_pending' } },
      { body: { error: 'slow_down', interval: 10 } },
      { body: { access_token: 'gho_token123', token_type: 'bearer', scope: 'repo,read:user' } },
      { body: { login: 'octo', name: 'Octo Cat' } },
    ];
    const github = fakeGitHub((url, count) => answers[count - 1]);
    const flow = new GitHubDeviceFlow({ clientId: 'Ov23liExample01', fetch: github.fetch, sleep: async (ms) => sleeps.push(ms), now });

    const start = await flow.start();
    expect(start).toMatchObject({ userCode: 'ABCD-1234', verificationUrl: GITHUB.verificationUrl, interval: 5 });
    expect(github.calls[0]).toMatchObject({ url: GITHUB.deviceCodeUrl, body: { client_id: 'Ov23liExample01', scope: GITHUB.scopes } });
    expect(github.calls[0].init.redirect).toBe('error');

    const result = await flow.wait(start);
    expect(result).toEqual({ token: 'gho_token123', scopes: ['repo', 'read:user'] });
    expect(sleeps).toEqual([5000, 5000, 10000]);
    expect(github.calls[1].body).toEqual({ client_id: 'Ov23liExample01', device_code: 'dev-1', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });

    expect(await flow.user(result.token)).toEqual({ login: 'octo', name: 'Octo Cat' });
    expect(github.calls[4].init.headers.Authorization).toBe('Bearer gho_token123');
  });

  it('reports a declined or expired link, a disabled device flow and an unreachable GitHub', async () => {
    const start = { deviceCode: 'd', userCode: 'ABCD-1234', interval: 5, expiresAt: 10 };
    for (const [error, text] of [['access_denied', 'declined'], ['expired_token', 'expired'], ['incorrect_client_credentials', 'refused the link']]) {
      const github = fakeGitHub(() => ({ body: { error } }));
      await expect(new GitHubDeviceFlow({ clientId: 'Ov23liExample01', fetch: github.fetch, sleep: noSleep, now }).wait(start)).rejects.toThrow(text);
    }
    const disabled = fakeGitHub(() => ({ body: { error: 'device_flow_disabled', error_description: 'Device Flow must be explicitly enabled' } }));
    await expect(new GitHubDeviceFlow({ clientId: 'Ov23liExample01', fetch: disabled.fetch, now }).start()).rejects.toMatchObject({ hint: expect.stringContaining('Enable "Device Flow"') });
    const offline = new GitHubDeviceFlow({ clientId: 'Ov23liExample01', fetch: async () => { throw new Error('getaddrinfo ENOTFOUND'); }, now });
    await expect(offline.start()).rejects.toThrow('Could not reach GitHub');
    const unexpected = fakeGitHub(() => ({ body: { device_code: 'd', user_code: '<script>' } }));
    await expect(new GitHubDeviceFlow({ clientId: 'Ov23liExample01', fetch: unexpected.fetch, now }).start()).rejects.toThrow('unexpected');
  });

  it('stops waiting when cancelled', async () => {
    const github = fakeGitHub(() => ({ body: { error: 'authorization_pending' } }));
    const flow = new GitHubDeviceFlow({ clientId: 'Ov23liExample01', fetch: github.fetch });
    const controller = new AbortController();
    const waiting = flow.wait({ deviceCode: 'd', interval: 5, expiresAt: Date.now() + 60_000 }, { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toThrow('cancelled');
    expect(github.calls).toHaveLength(0);
  });
});

function helperAnswer(env, input) {
  const command = env[`GIT_CONFIG_VALUE_${Number(env.GIT_CONFIG_COUNT) - 1}`].slice(1);
  return spawnSync('sh', ['-c', `${command} get`], { input, encoding: 'utf8' }).stdout;
}

describe('GitCredentialBridge', () => {
  it('answers Git only for https://github.com, and only while enabled', () => {
    const env = { PATH: process.env.PATH };
    const bridge = new GitCredentialBridge({ env, tmpdir: tempDir() });
    bridge.enable('gho_secret');
    expect(env.GIT_CONFIG_COUNT).toBe('2');
    expect(env.GIT_CONFIG_KEY_0).toBe(CREDENTIAL_KEY);
    expect(env.GIT_CONFIG_VALUE_0).toBe('');
    expect(Object.values(env).join('\n')).not.toContain('gho_secret');

    expect(helperAnswer(env, 'protocol=https\nhost=github.com\n')).toBe('username=x-access-token\npassword=gho_secret\n');
    expect(helperAnswer(env, 'protocol=https\nhost=gitlab.com\n')).toBe('');
    expect(helperAnswer(env, 'protocol=http\nhost=github.com\n')).toBe('');
    expect(helperAnswer(env, 'protocol=https\nhost=github.com.evil.example\n')).toBe('');

    const config = spawnSync('git', ['config', '--get-urlmatch', 'credential.helper', 'https://github.com/acme/shop.git'], { env: { ...process.env, ...env, HOME: tempDir(), GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    expect(config.stdout.trim()).toMatch(/^!sh '.+helper\.sh'$/);
    const other = spawnSync('git', ['config', '--get-urlmatch', 'credential.helper', 'https://gitlab.com/acme/shop.git'], { env: { ...process.env, ...env, HOME: tempDir(), GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    expect(other.stdout.trim()).toBe('');

    const dir = path.dirname(env.GIT_CONFIG_VALUE_1.match(/'(.+)'/)[1]);
    if (POSIX_MODES) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(dir, 'token')).mode & 0o777).toBe(0o600);
    }
    bridge.disable();
    expect(existsSync(dir)).toBe(false);
    expect(Object.keys(env).filter((key) => key.startsWith('GIT_CONFIG'))).toEqual([]);
  });

  it('keeps existing GIT_CONFIG_* entries and refuses unusable tokens', () => {
    const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.editor', GIT_CONFIG_VALUE_0: 'vim' };
    const bridge = new GitCredentialBridge({ env, tmpdir: tempDir() });
    bridge.enable('token');
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.editor', GIT_CONFIG_KEY_1: CREDENTIAL_KEY, GIT_CONFIG_KEY_2: CREDENTIAL_KEY });
    bridge.disable();
    expect(env).toEqual({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.editor', GIT_CONFIG_VALUE_0: 'vim' });
    expect(() => bridge.enable('bad token\nwith newline')).toThrow('not usable');
    expect(() => bridge.enable('')).toThrow('not usable');
  });
});
