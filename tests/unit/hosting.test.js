import { describe, expect, it } from 'vitest';
import { GitHubProvider, detectHosting, isGitHubWebUrl, overallState, webUrl } from '../../src/app/hosting.js';

function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers, redirect: init.redirect });
    const key = `${init.method} ${url.replace('https://api.github.com', '')}`;
    const route = routes[key];
    if (!route) throw new Error(`unexpected ${key}`);
    const { status = 200, body = null, headers = {} } = typeof route === 'function' ? route(init) : route;
    return { ok: status >= 200 && status < 300, status, headers: { get: (name) => headers[name] ?? null }, json: async () => body };
  };
  return { fetch, calls };
}

const provider = (routes) => {
  const fake = fakeFetch(routes);
  return { client: new GitHubProvider({ token: 'test-token', fetch: fake.fetch, owner: 'acme', repo: 'shop.web' }), calls: fake.calls };
};

describe('detectHosting', () => {
  it('recognizes GitHub, GitLab and Bitbucket remotes in every address form', () => {
    expect(detectHosting('https://github.com/acme/shop.web.git')).toMatchObject({ provider: 'github', owner: 'acme', repo: 'shop.web', supported: true });
    expect(detectHosting('git@github.com:acme/shop-api.git')).toMatchObject({ provider: 'github', owner: 'acme', repo: 'shop-api' });
    expect(detectHosting('ssh://git@ssh.github.com:443/acme/tool.git')).toMatchObject({ provider: 'github', owner: 'acme', repo: 'tool' });
    expect(detectHosting('https://gitlab.com/group/sub/project.git')).toMatchObject({ provider: 'gitlab', owner: 'group/sub', repo: 'project', supported: false, providerName: 'GitLab' });
    expect(detectHosting('git@bitbucket.org:team/repo.git')).toMatchObject({ provider: 'bitbucket', supported: false });
    expect(detectHosting('https://example.com/acme/repo.git')).toBeNull();
    expect(detectHosting('/local/path/repo')).toBeNull();
    expect(detectHosting('https://github.com/acme/repo/extra')).toBeNull();
    expect(detectHosting('https://github.com/acme/..')).toBeNull();
  });

  it('maps API addresses to github.com pages and only allows github.com pages', () => {
    expect(webUrl('https://api.github.com/repos/acme/shop/pulls/12')).toBe('https://github.com/acme/shop/pull/12');
    expect(webUrl('https://api.github.com/repos/acme/shop/issues/3')).toBe('https://github.com/acme/shop/issues/3');
    expect(webUrl('https://evil.example/repos/x')).toBeNull();
    expect(isGitHubWebUrl('https://github.com/acme/shop/pull/1')).toBe(true);
    expect(isGitHubWebUrl('https://github.com.evil.example/')).toBe(false);
    expect(isGitHubWebUrl('http://github.com/acme')).toBe(false);
    expect(isGitHubWebUrl('javascript:alert(1)')).toBe(false);
  });

  it('combines check runs and statuses into one state', () => {
    expect(overallState([], [])).toBe('none');
    expect(overallState([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }], [{ state: 'success' }])).toBe('success');
    expect(overallState([{ status: 'in_progress', conclusion: null }], [{ state: 'success' }])).toBe('pending');
    expect(overallState([{ status: 'completed', conclusion: 'failure' }], [{ state: 'pending' }])).toBe('failure');
  });
});

describe('GitHubProvider', () => {
  it('sends authenticated requests to the API only, without following redirects', async () => {
    const { client, calls } = provider({ 'GET /repos/acme/shop.web/pulls?state=open&per_page=50&sort=updated&direction=desc': { body: [{ number: 7, title: 'Login', state: 'open', draft: true, user: { login: 'zoe' }, head: { ref: 'feature/login' }, base: { ref: 'main' }, labels: [{ name: 'ui' }], updated_at: '2026-01-01T00:00:00Z', html_url: 'https://github.com/acme/shop.web/pull/7' }] } });
    expect(await client.pulls()).toEqual([{ number: 7, title: 'Login', state: 'open', draft: true, author: 'zoe', head: 'feature/login', base: 'main', labels: ['ui'], updated: '2026-01-01T00:00:00Z', url: 'https://github.com/acme/shop.web/pull/7' }]);
    expect(calls[0]).toMatchObject({ method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer test-token', 'X-GitHub-Api-Version': '2022-11-28' } });
    await expect(client.pulls({ state: 'merged' })).rejects.toThrow(/open, closed or all/);
  });

  it('loads a pull request with reviews, comments and CI, and merges only the reviewed head', async () => {
    const sha = 'a'.repeat(40);
    const { client, calls } = provider({
      'GET /repos/acme/shop.web/pulls/7': { body: { number: 7, title: 'Login', state: 'open', user: { login: 'zoe' }, head: { ref: 'f', sha }, base: { ref: 'main' }, body: 'Adds login', mergeable: true, mergeable_state: 'clean', commits: 2, additions: 10, deletions: 1, changed_files: 3 } },
      'GET /repos/acme/shop.web/pulls/7/reviews?per_page=50': { body: [{ user: { login: 'sam' }, state: 'APPROVED', submitted_at: 't' }, { user: { login: 'x' }, state: 'PENDING' }] },
      'GET /repos/acme/shop.web/issues/7/comments?per_page=50': { body: [{ user: { login: 'sam' }, body: 'nice', created_at: 't' }] },
      [`GET /repos/acme/shop.web/commits/${sha}/check-runs?per_page=100`]: { body: { check_runs: [{ name: 'Tests', status: 'completed', conclusion: 'success', html_url: 'https://github.com/x' }] } },
      [`GET /repos/acme/shop.web/commits/${sha}/status`]: { body: { statuses: [] } },
      'PUT /repos/acme/shop.web/pulls/7/merge': { body: { merged: true, sha: 'b'.repeat(40), message: 'Pull Request successfully merged' } },
    });
    const detail = await client.pull({ number: 7 });
    expect(detail).toMatchObject({ body: 'Adds login', mergeable: true, headSha: sha, reviews: [{ author: 'sam', state: 'APPROVED' }], comments: [{ author: 'sam', body: 'nice' }], ci: { state: 'success' } });
    expect(await client.mergePull({ number: 7, method: 'squash', sha })).toMatchObject({ merged: true });
    expect(calls.at(-1).body).toEqual({ merge_method: 'squash', sha });
    await expect(client.mergePull({ number: 7, method: 'squash', sha: 'stale' })).rejects.toThrow(/reload it/);
    await expect(client.mergePull({ number: 7, method: 'octopus', sha })).rejects.toThrow(/merge, squash or rebase/);
  });

  it('changes the base branch of a pull request', async () => {
    const { client, calls } = provider({ 'PATCH /repos/acme/shop.web/pulls/8': { body: { number: 8, title: 'Two', state: 'open', user: { login: 'zoe' }, head: { ref: 'feat-2' }, base: { ref: 'main' }, labels: [] } } });
    expect(await client.updatePullBase({ number: 8, base: 'main' })).toMatchObject({ number: 8, head: 'feat-2', base: 'main' });
    expect(calls[0]).toMatchObject({ method: 'PATCH', body: { base: 'main' } });
    await expect(client.updatePullBase({ number: 8, base: '' })).rejects.toThrow();
  });

  it('creates pull requests, issues, comments and releases with validated input', async () => {
    const { client, calls } = provider({
      'POST /repos/acme/shop.web/pulls': { status: 201, body: { number: 8, title: 'T', state: 'open', head: { ref: 'f' }, base: { ref: 'main' }, html_url: 'u' } },
      'POST /repos/acme/shop.web/issues': { status: 201, body: { number: 9, title: 'Bug', state: 'open', html_url: 'u' } },
      'POST /repos/acme/shop.web/issues/9/comments': { status: 201, body: { body: 'hi', html_url: 'u' } },
      'PATCH /repos/acme/shop.web/issues/9': { body: { number: 9, title: 'Bug', state: 'closed' } },
      'POST /repos/acme/shop.web/releases/generate-notes': { body: { name: 'v1.1', body: '## Changes' } },
      'POST /repos/acme/shop.web/releases': { status: 201, body: { id: 1, tag_name: 'v1.1', draft: true, html_url: 'u' } },
    });
    await client.createPull({ title: ' T ', head: 'feature/x', base: 'main', draft: true });
    expect(calls[0].body).toEqual({ title: 'T', body: '', head: 'feature/x', base: 'main', draft: true });
    await expect(client.createPull({ title: 'T', head: '--force', base: 'main' })).rejects.toThrow(/valid branch/);
    await expect(client.createPull({ title: ' ', head: 'a', base: 'main' })).rejects.toThrow(/a title/);
    expect(await client.createIssue({ title: 'Bug', body: 'Steps' })).toMatchObject({ number: 9 });
    await client.comment({ number: 9, body: 'hi' });
    expect(await client.setIssueState({ number: 9, state: 'closed' })).toMatchObject({ state: 'closed' });
    await expect(client.setIssueState({ number: 9, state: 'deleted' })).rejects.toThrow(/open or closed/);
    expect(await client.generateNotes({ tag: 'v1.1', target: 'main' })).toEqual({ name: 'v1.1', body: '## Changes' });
    expect(await client.createRelease({ tag: 'v1.1', target: 'main', body: 'notes' })).toMatchObject({ draft: true });
    expect(calls.at(-1).body).toEqual({ tag_name: 'v1.1', target_commitish: 'main', name: 'v1.1', body: 'notes', draft: true, prerelease: false });
  });

  it('lists issues without pull requests and filters by assignee', async () => {
    const { client } = provider({ 'GET /repos/acme/shop.web/issues?state=open&per_page=50&sort=updated&direction=desc&assignee=zoe': { body: [{ number: 1, title: 'Issue', state: 'open' }, { number: 2, title: 'PR', state: 'open', pull_request: {} }] } });
    expect((await client.issues({ assignee: 'zoe' })).map((entry) => entry.number)).toEqual([1]);
    await expect(client.issues({ assignee: 'bad name&x=1' })).rejects.toThrow(/user name/);
  });

  it('explains GitHub errors', async () => {
    const { client } = provider({
      'GET /repos/acme/shop.web/releases?per_page=30': { status: 401, body: { message: 'Bad credentials' } },
      'GET /repos/acme/shop.web/actions/runs?per_page=20': { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0' } },
      'POST /repos/acme/shop.web/issues': { status: 422, body: { message: 'Validation Failed', errors: [{ message: 'title is too long' }] } },
    });
    await expect(client.releases()).rejects.toThrow(/Link GitHub again/);
    await expect(client.workflowRuns()).rejects.toThrow(/rate limit/);
    await expect(client.createIssue({ title: 'x' })).rejects.toThrow(/422: Validation Failed: title is too long/);
    expect(() => new GitHubProvider({ token: null, owner: 'a', repo: 'b' })).toThrow(/Link your GitHub account/);
    expect(() => new GitHubProvider({ token: 't', owner: '../x', repo: 'b' })).toThrow(/not a GitHub repository/);
  });

  it('lists notifications with their github.com pages and marks them read', async () => {
    const fake = fakeFetch({
      'GET /notifications?per_page=50': { body: [{ id: '123', unread: true, reason: 'review_requested', updated_at: 't', repository: { full_name: 'acme/shop', html_url: 'https://github.com/acme/shop' }, subject: { type: 'PullRequest', title: 'Login', url: 'https://api.github.com/repos/acme/shop/pulls/7' } }] },
      'PATCH /notifications/threads/123': { status: 205 },
    });
    const list = await GitHubProvider.notifications({ token: 't', fetch: fake.fetch });
    expect(list).toEqual([{ id: '123', unread: true, reason: 'review_requested', updated: 't', repository: 'acme/shop', type: 'PullRequest', title: 'Login', url: 'https://github.com/acme/shop/pull/7' }]);
    expect(await GitHubProvider.markRead({ token: 't', fetch: fake.fetch, id: '123' })).toBe(true);
    await expect(GitHubProvider.markRead({ token: 't', fetch: fake.fetch, id: '../x' })).rejects.toThrow(/notification/);
  });
});
