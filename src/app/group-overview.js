import { existsSync } from 'node:fs';
import path from 'node:path';
import { GitClient } from '../git/git-client.js';
import { Repository } from '../git/repository.js';

const CONCURRENCY = 4;

function countChanges(entries) {
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  for (const entry of entries) {
    if (entry.kind === 'untracked') counts.untracked += 1;
    else if (entry.kind === 'unmerged') counts.conflicted += 1;
    else if (entry.kind === 'changed' || entry.kind === 'renamed') {
      if (entry.x !== '.') counts.staged += 1;
      if (entry.y !== '.') counts.unstaged += 1;
    }
  }
  return counts;
}

function stateOf(item) {
  if (item.missing) return 'missing';
  if (item.error) return 'error';
  if (item.operation || item.changes.conflicted) return 'attention';
  if (item.changes.staged || item.changes.unstaged || item.changes.untracked) return 'changes';
  if (item.behind || item.ahead) return 'sync';
  return 'clean';
}

export class GroupOverview {
  #env;
  #registry;

  constructor({ env, registry }) {
    this.#env = env;
    this.#registry = registry;
  }

  static summarize(items) {
    const summary = { total: items.length, clean: 0, changes: 0, sync: 0, attention: 0, missing: 0, error: 0, forecast: 0 };
    for (const item of items) {
      summary[item.state] += 1;
      if (item.forecast) summary.forecast += 1;
    }
    return summary;
  }

  async describe(group) {
    const repositories = await this.inspectAll(group.repositories);
    return { name: group.name, repositories, summary: GroupOverview.summarize(repositories) };
  }

  async inspectAll(dirs) {
    const results = new Array(dirs.length);
    let next = 0;
    const worker = async () => {
      while (next < dirs.length) {
        const index = next++;
        results[index] = await this.inspect(dirs[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, dirs.length) }, worker));
    return results;
  }

  async inspect(dir) {
    const base = { path: dir, name: path.basename(dir) };
    if (!existsSync(dir)) return { ...base, missing: true, state: 'missing' };
    let repo;
    try {
      repo = await Repository.open(new GitClient({ cwd: dir, env: this.#env }));
    } catch (error) {
      return { ...base, error: error.message, state: 'error' };
    }
    try {
      const branch = await repo.currentBranch();
      const head = await repo.headCommit();
      const upstream = branch ? await repo.remotes.upstream() : null;
      const counts = upstream ? await repo.remotes.aheadBehind() : null;
      const [last] = head ? (await repo.history.log({ limit: 1 })).commits : [];
      const item = {
        ...base,
        branch,
        head,
        upstream,
        ahead: counts?.ahead ?? 0,
        behind: counts?.behind ?? 0,
        operation: repo.operationInProgress(),
        changes: countChanges(await repo.index.status()),
        stashes: (await repo.stashes.list()).length,
        registered: (await this.#registry.registrationStatus(repo)) === 'yes',
        forecast: await repo.forecast.quick().catch(() => null),
        lastCommit: last ? { short: last.short, subject: last.subject, author: last.author, date: last.date } : null,
      };
      return { ...item, state: stateOf(item) };
    } catch (error) {
      return { ...base, error: error.message, state: 'error' };
    }
  }
}
