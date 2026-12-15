import { UsageError, WorkflowError } from '../utils/errors.js';

const API = 'https://api.github.com';
const WEB = 'https://github.com';
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const HOSTS = { 'github.com': 'github', 'gitlab.com': 'gitlab', 'bitbucket.org': 'bitbucket' };
export const PROVIDER_NAMES = Object.freeze({ github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' });

export function detectHosting(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const text = url.trim();
  let host;
  let path;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(text);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      host = parsed.hostname.toLowerCase();
      path = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  } else if (scp) {
    host = scp[1].toLowerCase();
    path = scp[2];
  } else return null;
  const provider = HOSTS[host.replace(/^www\./, '').replace(/^ssh\./, '')];
  if (!provider) return null;
  const parts = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '').split('/');
  if (parts.length < 2 || parts.some((part) => !NAME.test(part))) return null;
  if (provider === 'github' && parts.length !== 2) return null;
  return { provider, providerName: PROVIDER_NAMES[provider], host, owner: parts.slice(0, -1).join('/'), repo: parts.at(-1), supported: provider === 'github' };
}

export function webUrl(apiUrl) {
  if (typeof apiUrl !== 'string' || !apiUrl.startsWith(`${API}/repos/`)) return null;
  return apiUrl.replace(`${API}/repos/`, `${WEB}/`).replace(/\/pulls\/(\d+)$/, '/pull/$1').replace(/\/commits\/([0-9a-f]+)$/, '/commit/$1');
}

export function isGitHubWebUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com';
  } catch {
    return false;
  }
}

const number = (value, what) => {
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1) throw new UsageError(`Choose a ${what}.`);
  return result;
};

const requiredText = (value, what, max) => {
  if (typeof value !== 'string' || !value.trim()) throw new UsageError(`Enter ${what}.`);
  if (value.length > max) throw new UsageError(`${what[0].toUpperCase()}${what.slice(1)} is too long.`);
  return value.trim();
};

const optionalBody = (value) => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > 65000) throw new UsageError('The description is too long.');
  return value;
};

const ref = (value, what) => {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('-') || /[\s~^:?*[\\\0]|\.\.|@\{/.test(value)) throw new UsageError(`Enter a valid ${what}.`);
  return value.trim();
};

const user = (entry) => (entry && typeof entry.login === 'string' ? entry.login : null);
const labels = (list) => (Array.isArray(list) ? list.map((label) => (typeof label === 'string' ? label : label?.name)).filter((name) => typeof name === 'string') : []);

function pullSummary(entry) {
  return {
    number: entry.number,
    title: entry.title,
    state: entry.merged_at ? 'merged' : entry.state,
    draft: entry.draft === true,
    author: user(entry.user),
    head: entry.head?.ref ?? null,
    base: entry.base?.ref ?? null,
    labels: labels(entry.labels),
    updated: entry.updated_at,
    url: entry.html_url,
  };
}

function issueSummary(entry) {
  return { number: entry.number, title: entry.title, state: entry.state, author: user(entry.user), labels: labels(entry.labels), comments: entry.comments ?? 0, assignees: (entry.assignees ?? []).map(user).filter(Boolean), updated: entry.updated_at, url: entry.html_url };
}

function checkSummary(run) {
  return { name: run.name, status: run.status, conclusion: run.conclusion, url: run.html_url ?? run.details_url ?? null, started: run.started_at ?? null, completed: run.completed_at ?? null };
}

export function overallState(checks, statuses) {
  const states = [
    ...checks.map((run) => (run.status !== 'completed' ? 'pending' : ['success', 'neutral', 'skipped'].includes(run.conclusion) ? 'success' : 'failure')),
    ...statuses.map((status) => (status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'failure')),
  ];
  if (!states.length) return 'none';
  if (states.includes('failure')) return 'failure';
  if (states.includes('pending')) return 'pending';
  return 'success';
}

export class GitHubProvider {
  #token;
  #fetch;
  #owner;
  #repo;

  constructor({ token, fetch = globalThis.fetch, owner, repo }) {
    if (!token) throw new WorkflowError('Link your GitHub account first.', { hint: 'Account Settings → GitHub.' });
    if (!NAME.test(owner ?? '') || !NAME.test(repo ?? '')) throw new UsageError('This is not a GitHub repository address.');
    this.#token = token;
    this.#fetch = fetch;
    this.#owner = owner;
    this.#repo = repo;
  }

  get #base() {
    return `/repos/${encodeURIComponent(this.#owner)}/${encodeURIComponent(this.#repo)}`;
  }

  async request(method, path, body) {
    let response;
    try {
      response = await this.#fetch(`${API}${path}`, {
        method,
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${this.#token}`, 'User-Agent': 'git-workflow', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
      });
    } catch (error) {
      throw new WorkflowError('Could not reach GitHub.', { hint: error.message });
    }
    if (response.status === 204 || response.status === 205) return null;
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.ok) return data;
    const detail = [data?.message, ...(Array.isArray(data?.errors) ? data.errors.map((entry) => entry?.message ?? entry?.code).filter(Boolean) : [])].filter(Boolean).join(': ');
    if (response.status === 401) throw new WorkflowError('GitHub did not accept the token. Link GitHub again in Account Settings.');
    if (response.status === 403 && response.headers?.get?.('x-ratelimit-remaining') === '0') throw new WorkflowError('GitHub’s rate limit is used up. Try again later.');
    if (response.status === 403) throw new WorkflowError(`GitHub refused: ${detail || 'no permission'}.`, { hint: 'The linked account may lack access to this repository, or an organization may restrict the app.' });
    if (response.status === 404) throw new WorkflowError('GitHub could not find it, or the linked account cannot see it.');
    throw new WorkflowError(`GitHub answered ${response.status}${detail ? `: ${detail}` : '.'}`);
  }

  async pulls({ state = 'open' } = {}) {
    if (!['open', 'closed', 'all'].includes(state)) throw new UsageError('Choose open, closed or all.');
    const data = await this.request('GET', `${this.#base}/pulls?state=${state}&per_page=50&sort=updated&direction=desc`);
    return data.map(pullSummary);
  }

  async pull({ number: value } = {}) {
    const id = number(value, 'pull request');
    const entry = await this.request('GET', `${this.#base}/pulls/${id}`);
    const [reviews, comments, ci] = await Promise.all([
      this.request('GET', `${this.#base}/pulls/${id}/reviews?per_page=50`),
      this.request('GET', `${this.#base}/issues/${id}/comments?per_page=50`),
      this.status({ ref: entry.head?.sha }),
    ]);
    return {
      ...pullSummary(entry),
      body: entry.body ?? '',
      mergeable: entry.mergeable,
      mergeableState: entry.mergeable_state ?? null,
      commits: entry.commits ?? 0,
      additions: entry.additions ?? 0,
      deletions: entry.deletions ?? 0,
      changedFiles: entry.changed_files ?? 0,
      headSha: entry.head?.sha ?? null,
      reviews: reviews.filter((review) => review.state !== 'PENDING').map((review) => ({ author: user(review.user), state: review.state, submitted: review.submitted_at })),
      comments: comments.map((comment) => ({ author: user(comment.user), body: comment.body ?? '', created: comment.created_at })),
      ci,
    };
  }

  async createPull({ title, body, head, base, draft = false } = {}) {
    const entry = await this.request('POST', `${this.#base}/pulls`, { title: requiredText(title, 'a title', 256), body: optionalBody(body), head: ref(head, 'branch to merge'), base: ref(base, 'base branch'), draft: draft === true });
    return pullSummary(entry);
  }

  async updatePullBase({ number: value, base } = {}) {
    const entry = await this.request('PATCH', `${this.#base}/pulls/${number(value, 'pull request')}`, { base: ref(base, 'base branch') });
    return pullSummary(entry);
  }

  async mergePull({ number: value, method = 'merge', sha } = {}) {
    if (!['merge', 'squash', 'rebase'].includes(method)) throw new UsageError('Choose merge, squash or rebase.');
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new UsageError('The pull request changed; reload it before merging.');
    const result = await this.request('PUT', `${this.#base}/pulls/${number(value, 'pull request')}/merge`, { merge_method: method, sha });
    return { merged: result?.merged === true, sha: result?.sha ?? null, message: result?.message ?? '' };
  }

  async issues({ state = 'open', assignee = null } = {}) {
    if (!['open', 'closed', 'all'].includes(state)) throw new UsageError('Choose open, closed or all.');
    if (assignee !== null && !/^[A-Za-z0-9-]{1,39}$/.test(assignee)) throw new UsageError('That is not a GitHub user name.');
    const data = await this.request('GET', `${this.#base}/issues?state=${state}&per_page=50&sort=updated&direction=desc${assignee ? `&assignee=${assignee}` : ''}`);
    return data.filter((entry) => !entry.pull_request).map(issueSummary);
  }

  async issue({ number: value } = {}) {
    const id = number(value, 'issue');
    const [entry, comments] = await Promise.all([this.request('GET', `${this.#base}/issues/${id}`), this.request('GET', `${this.#base}/issues/${id}/comments?per_page=100`)]);
    return { ...issueSummary(entry), body: entry.body ?? '', comments: comments.map((comment) => ({ author: user(comment.user), body: comment.body ?? '', created: comment.created_at })) };
  }

  async createIssue({ title, body } = {}) {
    return issueSummary(await this.request('POST', `${this.#base}/issues`, { title: requiredText(title, 'a title', 256), body: optionalBody(body) }));
  }

  async comment({ number: value, body } = {}) {
    const entry = await this.request('POST', `${this.#base}/issues/${number(value, 'issue or pull request')}/comments`, { body: requiredText(body, 'a comment', 65000) });
    return { author: user(entry.user), body: entry.body ?? '', created: entry.created_at, url: entry.html_url };
  }

  async setIssueState({ number: value, state } = {}) {
    if (!['open', 'closed'].includes(state)) throw new UsageError('Choose open or closed.');
    return issueSummary(await this.request('PATCH', `${this.#base}/issues/${number(value, 'issue')}`, { state }));
  }

  async status({ ref: sha } = {}) {
    const target = ref(sha, 'commit');
    const [checks, combined] = await Promise.all([this.request('GET', `${this.#base}/commits/${encodeURIComponent(target)}/check-runs?per_page=100`), this.request('GET', `${this.#base}/commits/${encodeURIComponent(target)}/status`)]);
    const runs = (checks?.check_runs ?? []).map(checkSummary);
    const statuses = (combined?.statuses ?? []).map((status) => ({ name: status.context, state: status.state, description: status.description ?? '', url: status.target_url ?? null }));
    return { sha: target, state: overallState(runs, statuses), checks: runs, statuses };
  }

  async workflowRuns({ branch = null } = {}) {
    const data = await this.request('GET', `${this.#base}/actions/runs?per_page=20${branch ? `&branch=${encodeURIComponent(ref(branch, 'branch'))}` : ''}`);
    return (data?.workflow_runs ?? []).map((run) => ({ id: run.id, name: run.name, title: run.display_title ?? run.head_commit?.message?.split('\n')[0] ?? '', branch: run.head_branch, sha: run.head_sha, event: run.event, status: run.status, conclusion: run.conclusion, created: run.created_at, url: run.html_url }));
  }

  async rerunFailed({ id } = {}) {
    await this.request('POST', `${this.#base}/actions/runs/${number(id, 'workflow run')}/rerun-failed-jobs`);
    return true;
  }

  async releases() {
    const data = await this.request('GET', `${this.#base}/releases?per_page=30`);
    return data.map((entry) => ({ id: entry.id, tag: entry.tag_name, name: entry.name || entry.tag_name, draft: entry.draft === true, prerelease: entry.prerelease === true, author: user(entry.author), published: entry.published_at, created: entry.created_at, body: entry.body ?? '', url: entry.html_url, assets: (entry.assets ?? []).map((asset) => ({ name: asset.name, size: asset.size, downloads: asset.download_count })) }));
  }

  async generateNotes({ tag, target, previous = null } = {}) {
    const data = await this.request('POST', `${this.#base}/releases/generate-notes`, { tag_name: ref(tag, 'tag'), target_commitish: ref(target, 'branch or commit'), ...(previous ? { previous_tag_name: ref(previous, 'previous tag') } : {}) });
    return { name: data?.name ?? '', body: data?.body ?? '' };
  }

  async createRelease({ tag, target, name, body, draft = true, prerelease = false } = {}) {
    const entry = await this.request('POST', `${this.#base}/releases`, { tag_name: ref(tag, 'tag'), target_commitish: ref(target, 'branch or commit'), name: requiredText(name || tag, 'a name', 256), body: optionalBody(body), draft: draft === true, prerelease: prerelease === true });
    return { id: entry.id, tag: entry.tag_name, draft: entry.draft === true, url: entry.html_url };
  }

  static async notifications({ token, fetch = globalThis.fetch, all = false }) {
    const client = new GitHubProvider({ token, fetch, owner: 'x', repo: 'x' });
    const data = await client.request('GET', `/notifications?per_page=50${all ? '&all=true' : ''}`);
    return data.map((entry) => ({
      id: String(entry.id),
      unread: entry.unread === true,
      reason: entry.reason,
      updated: entry.updated_at,
      repository: entry.repository?.full_name ?? null,
      type: entry.subject?.type ?? null,
      title: entry.subject?.title ?? '',
      url: webUrl(entry.subject?.url) ?? (entry.repository?.html_url ?? null),
    }));
  }

  static async markRead({ token, fetch = globalThis.fetch, id }) {
    if (typeof id !== 'string' || !/^\d{1,20}$/.test(id)) throw new UsageError('Choose a notification.');
    const client = new GitHubProvider({ token, fetch, owner: 'x', repo: 'x' });
    await client.request('PATCH', `/notifications/threads/${id}`);
    return true;
  }
}

export async function hostingTarget(repo) {
  const out = await repo.git.output(['remote', '-v']);
  const remotes = new Map();
  for (const line of out.split('\n')) {
    const match = /^(\S+)\t(\S+) \(fetch\)$/.exec(line.trim());
    if (match) remotes.set(match[1], match[2]);
  }
  if (!remotes.size) return null;
  const branch = await repo.currentBranch();
  const tracked = branch ? await repo.git.run(['config', '--get', `branch.${branch}.remote`]) : { code: 1 };
  const order = [tracked.code === 0 ? tracked.stdout.trim() : null, 'origin', 'upstream', ...remotes.keys()].filter((name, index, list) => name && remotes.has(name) && list.indexOf(name) === index);
  for (const name of order) {
    const found = detectHosting(remotes.get(name));
    if (found) return { remote: name, url: remotes.get(name), ...found, branch };
  }
  return { remote: order[0], url: remotes.get(order[0]), provider: null, providerName: null, supported: false, branch };
}
