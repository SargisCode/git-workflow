import { UsageError, WorkflowError } from '../utils/errors.js';

export const GITHUB = Object.freeze({
  deviceCodeUrl: 'https://github.com/login/device/code',
  tokenUrl: 'https://github.com/login/oauth/access_token',
  userUrl: 'https://api.github.com/user',
  reposUrl: 'https://api.github.com/user/repos',
  verificationUrl: 'https://github.com/login/device',
  scopes: 'repo read:user',
});

const CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;
const USER_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

export function normalizeClientId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!CLIENT_ID.test(id)) {
    throw new UsageError('Enter the client ID of a GitHub OAuth app.', {
      hint: 'Create one under GitHub → Settings → Developer settings → OAuth Apps, with "Enable Device Flow" checked.',
    });
  }
  return id;
}

function abortError() {
  return new WorkflowError('Linking GitHub was cancelled.');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class GitHubDeviceFlow {
  #clientId;
  #fetch;
  #sleep;
  #now;

  constructor({ clientId, fetch = globalThis.fetch, sleep: wait = sleep, now = Date.now }) {
    this.#clientId = normalizeClientId(clientId);
    this.#fetch = fetch;
    this.#sleep = wait;
    this.#now = now;
  }

  async start() {
    const data = await this.#post(GITHUB.deviceCodeUrl, { client_id: this.#clientId, scope: GITHUB.scopes });
    if (data.error) throw new WorkflowError(`GitHub refused to start linking: ${data.error_description ?? data.error}.`, { hint: data.error === 'device_flow_disabled' ? 'Enable "Device Flow" in the OAuth app settings.' : undefined });
    if (typeof data.device_code !== 'string' || !USER_CODE.test(data.user_code ?? '')) throw new WorkflowError('GitHub sent an unexpected answer.');
    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUrl: GITHUB.verificationUrl,
      interval: Math.max(5, Number(data.interval) || 5),
      expiresAt: this.#now() + Math.max(60, Number(data.expires_in) || 900) * 1000,
    };
  }

  async wait(start, { signal } = {}) {
    let interval = start.interval;
    while (this.#now() < start.expiresAt) {
      await this.#sleep(interval * 1000, signal);
      const data = await this.#post(GITHUB.tokenUrl, { client_id: this.#clientId, device_code: start.deviceCode, grant_type: DEVICE_GRANT }, signal);
      if (typeof data.access_token === 'string' && data.access_token) {
        if (String(data.token_type).toLowerCase() !== 'bearer') throw new WorkflowError('GitHub sent an unexpected token type.');
        return { token: data.access_token, scopes: String(data.scope ?? '').split(/[ ,]+/).filter(Boolean) };
      }
      switch (data.error) {
        case 'authorization_pending':
          break;
        case 'slow_down':
          interval = Math.max(interval + 5, Number(data.interval) || 0);
          break;
        case 'expired_token':
          throw new WorkflowError('The code expired before it was entered. Start linking again.');
        case 'access_denied':
          throw new WorkflowError('Linking was declined on GitHub.');
        default:
          throw new WorkflowError(`GitHub refused the link: ${data.error_description ?? data.error ?? 'unknown error'}.`);
      }
    }
    throw new WorkflowError('The code expired before it was entered. Start linking again.');
  }

  async user(token) {
    const response = await this.#request(GITHUB.userUrl, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'git-workflow', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (response.status === 401) throw new WorkflowError('GitHub did not accept the token.');
    if (!response.ok) throw new WorkflowError(`GitHub answered ${response.status} when reading the account.`);
    const data = await response.json();
    if (typeof data.login !== 'string') throw new WorkflowError('GitHub sent an unexpected answer.');
    return { login: data.login, name: typeof data.name === 'string' ? data.name : null };
  }

  async #post(url, fields, signal) {
    const response = await this.#request(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'git-workflow' },
      body: new URLSearchParams(fields).toString(),
      signal,
    });
    if (!response.ok) throw new WorkflowError(`GitHub answered ${response.status}.`);
    return response.json();
  }

  async #request(url, init) {
    try {
      return await this.#fetch(url, { ...init, redirect: 'error' });
    } catch (error) {
      if (init.signal?.aborted) throw abortError();
      throw new WorkflowError('Could not reach GitHub.', { hint: error.message });
    }
  }
}

export async function listGitHubRepositories({ token, fetch, limit = 300 }) {
  const repositories = [];
  for (let page = 1; repositories.length < limit && page <= 10; page += 1) {
    const url = `${GITHUB.reposUrl}?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=${page}`;
    let response;
    try {
      response = await fetch(url, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'git-workflow', 'X-GitHub-Api-Version': '2022-11-28' },
        redirect: 'error',
      });
    } catch (error) {
      throw new WorkflowError('Could not reach GitHub.', { hint: error.message });
    }
    if (response.status === 401) throw new WorkflowError('GitHub did not accept the token. Link GitHub again.');
    if (!response.ok) throw new WorkflowError(`GitHub answered ${response.status} when listing repositories.`);
    const data = await response.json();
    if (!Array.isArray(data)) throw new WorkflowError('GitHub sent an unexpected answer.');
    for (const entry of data) {
      if (typeof entry?.full_name !== 'string' || typeof entry?.clone_url !== 'string' || !entry.clone_url.startsWith('https://github.com/')) continue;
      repositories.push({
        fullName: entry.full_name,
        name: typeof entry.name === 'string' ? entry.name : entry.full_name.split('/').pop(),
        description: typeof entry.description === 'string' ? entry.description : null,
        private: entry.private === true,
        fork: entry.fork === true,
        httpsUrl: entry.clone_url,
        sshUrl: typeof entry.ssh_url === 'string' ? entry.ssh_url : null,
        updated: Date.parse(entry.pushed_at ?? entry.updated_at ?? '') || 0,
      });
    }
    if (data.length < 100) break;
  }
  return repositories.slice(0, limit);
}

