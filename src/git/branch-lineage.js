import { UsageError } from '../utils/errors.js';

const FIELD = '\x1f';
const CONCURRENCY = 4;
const COMMIT_LIMIT = 50;
const AUTHOR_SCAN_LIMIT = 1000;
const DEFAULT_NAMES = ['main', 'master', 'trunk', 'develop'];

async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function parseReflog(text) {
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [selector, subject, name, email] = line.split(FIELD);
      const time = /@\{(\d+)\}$/.exec(selector);
      return { time: time ? Number(time[1]) : 0, subject: subject ?? '', name: name ?? '', email: email ?? '' };
    });
}

function parseCommits(text) {
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, short, author, email, date, subject] = line.split(FIELD);
      return { sha, short, author, email, date: Number(date) || 0, subject };
    });
}

const COMMIT_FORMAT = ['%H', '%h', '%an', '%ae', '%at', '%s'].join('%x1f');

export class BranchLineage {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async describe() {
    const { local, remote } = await this.#repo.branches.list();
    const names = local.map((branch) => branch.name);
    const base = await this.defaultBranch(names);
    const nameSet = new Set(names);
    const upstreams = new Map(local.filter((branch) => branch.upstream).map((branch) => [branch.upstream, branch.name]));
    const headLog = await this.#reflog('HEAD');
    const depths = new Map(await mapLimit(names, CONCURRENCY, async (name) => [name, await this.#count([`refs/heads/${name}`])]));
    const dates = new Map(local.map((branch) => [branch.name, branch.date]));
    const order = [...names].sort((a, b) => (b === base) - (a === base) || depths.get(a) - depths.get(b) || dates.get(a) - dates.get(b) || a.localeCompare(b));
    const rank = new Map(order.map((name, index) => [name, index]));
    const found = await mapLimit(local, CONCURRENCY, (branch) =>
      this.#parentOf(branch.name, { nameSet, base, upstreams, headLog, earlier: order.slice(0, rank.get(branch.name)), rank }),
    );
    const parents = new Map(local.map((branch, index) => [branch.name, found[index]]));
    for (const name of names) {
      const seen = new Set([name]);
      let cursor = parents.get(name).parent;
      while (cursor) {
        if (seen.has(cursor)) {
          parents.set(name, { ...parents.get(name), parent: null, source: null, cycle: true });
          break;
        }
        seen.add(cursor);
        cursor = parents.get(cursor)?.parent ?? null;
      }
    }
    const nodes = await mapLimit(local, CONCURRENCY, async (branch) => {
      const info = parents.get(branch.name);
      const counts = info.parent ? await this.#leftRight(`refs/heads/${info.parent}`, `refs/heads/${branch.name}`) : null;
      return {
        ...branch,
        parent: info.parent,
        parentSource: info.source,
        created: info.created,
        aheadOfParent: counts?.right ?? 0,
        behindParent: counts?.left ?? 0,
        children: [],
        isDefault: branch.name === base,
      };
    });
    const byName = new Map(nodes.map((node) => [node.name, node]));
    for (const node of nodes) if (node.parent) byName.get(node.parent)?.children.push(node.name);
    const remoteNodes = await this.#remoteTree(remote, local, base, byName);
    return { base, nodes, remote, remoteNodes };
  }

  async #remoteTree(remote, local, localBase, localNodes) {
    const groups = new Map();
    for (const branch of remote) groups.set(branch.remote, [...(groups.get(branch.remote) ?? []), branch]);
    const trackedBy = new Map();
    for (const branch of local) if (branch.upstream) trackedBy.set(branch.upstream, [...(trackedBy.get(branch.upstream) ?? []), branch.name]);
    const all = [];
    for (const [remoteName, branches] of groups) {
      const names = branches.map((branch) => branch.name);
      const head = await this.#git.run(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remoteName}/HEAD`]);
      const headName = head.code === 0 ? head.stdout.trim() : '';
      const base = [headName, localBase ? `${remoteName}/${localBase}` : null, ...DEFAULT_NAMES.map((name) => `${remoteName}/${name}`)].find((name) => name && names.includes(name)) ?? null;
      const refOf = (name) => `refs/remotes/${name}`;
      const depths = new Map(await mapLimit(names, CONCURRENCY, async (name) => [name, await this.#count([refOf(name)])]));
      const dates = new Map(branches.map((branch) => [branch.name, branch.date]));
      const order = [...names].sort((a, b) => (b === base) - (a === base) || depths.get(a) - depths.get(b) || dates.get(a) - dates.get(b) || a.localeCompare(b));
      const rank = new Map(order.map((name, index) => [name, index]));
      const nameSet = new Set(names);
      const mirrored = (branch) => {
        const twin = localNodes.get(branch.name.slice(remoteName.length + 1));
        const localParent = twin?.parentSource === 'reflog' ? twin.parent : null;
        const candidate = localParent ? `${remoteName}/${localParent}` : null;
        return candidate && candidate !== branch.name && nameSet.has(candidate) ? candidate : null;
      };
      const found = await mapLimit(branches, CONCURRENCY, async (branch) => {
        if (branch.name === base) return { parent: null, source: null };
        const fromLocal = mirrored(branch);
        if (fromLocal) return { parent: fromLocal, source: 'local' };
        const inferred = await this.#infer(branch.name, order.slice(0, rank.get(branch.name)), rank, { refOf, namespace: `refs/remotes/${remoteName}` });
        return { parent: inferred, source: inferred ? 'history' : null };
      });
      const parentOf = new Map(branches.map((branch, index) => [branch.name, found[index]]));
      for (const name of names) {
        const seen = new Set([name]);
        let cursor = parentOf.get(name).parent;
        while (cursor) {
          if (seen.has(cursor)) {
            parentOf.set(name, { parent: null, source: null });
            break;
          }
          seen.add(cursor);
          cursor = parentOf.get(cursor)?.parent ?? null;
        }
      }
      const nodes = await mapLimit(branches, CONCURRENCY, async (branch) => {
        const { parent, source } = parentOf.get(branch.name);
        const counts = parent ? await this.#leftRight(refOf(parent), refOf(branch.name)) : null;
        return {
          ...branch,
          short: branch.name.slice(remoteName.length + 1),
          current: false,
          upstream: null,
          parent,
          parentSource: source,
          created: null,
          aheadOfParent: counts?.right ?? 0,
          behindParent: counts?.left ?? 0,
          children: [],
          isDefault: branch.name === base,
          trackedBy: trackedBy.get(branch.name) ?? [],
        };
      });
      const byName = new Map(nodes.map((node) => [node.name, node]));
      for (const node of nodes) if (node.parent) byName.get(node.parent)?.children.push(node.name);
      all.push(...nodes);
    }
    return all;
  }

  async details(name) {
    const lineage = await this.describe();
    const node = lineage.nodes.find((entry) => entry.name === name);
    if (node) return this.#localDetails(node, lineage);
    const remote = lineage.remoteNodes.find((entry) => entry.name === name);
    if (remote) return this.#remoteDetails(remote, lineage);
    throw new UsageError(`There is no branch "${name}".`);
  }

  async defaultBranch(names) {
    const result = await this.#git.run(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    const remoteHead = result.code === 0 ? result.stdout.trim() : '';
    const fromRemote = remoteHead.includes('/') ? remoteHead.slice(remoteHead.indexOf('/') + 1) : null;
    if (fromRemote && names.includes(fromRemote)) return fromRemote;
    return DEFAULT_NAMES.find((candidate) => names.includes(candidate)) ?? null;
  }

  async #localDetails(node, lineage) {
    const ref = `refs/heads/${node.name}`;
    const parentRef = node.parent ? `refs/heads/${node.parent}` : null;
    const forkSha = parentRef ? await this.#mergeBase(parentRef, ref) : null;
    const range = forkSha ? [`${forkSha}..${ref}`] : [ref];
    const [total, commits, scan, fork, stat, tip, merged] = await Promise.all([
      this.#count(range),
      this.#log(range, COMMIT_LIMIT),
      this.#log(range, AUTHOR_SCAN_LIMIT),
      forkSha ? this.#commit(forkSha) : null,
      forkSha ? this.#shortstat(forkSha, ref) : null,
      this.#commit(ref),
      parentRef ? this.#mergedInto(ref, parentRef) : false,
    ]);
    const first = forkSha ? scan.at(-1) ?? null : null;
    return {
      kind: 'local',
      name: node.name,
      current: node.current,
      isDefault: node.isDefault,
      upstream: node.upstream,
      ahead: node.ahead,
      behind: node.behind,
      gone: node.gone,
      parent: node.parent,
      parentSource: node.parentSource,
      aheadOfParent: node.aheadOfParent,
      behindParent: node.behindParent,
      merged,
      children: node.children,
      created: node.created,
      fork,
      tip,
      firstCommit: first,
      commits,
      totalCommits: total,
      authors: this.#authors(scan),
      authorsComplete: total <= AUTHOR_SCAN_LIMIT,
      stat,
      base: lineage.base,
    };
  }

  async #remoteDetails(remote, lineage) {
    const ref = `refs/remotes/${remote.name}`;
    const localBase = lineage.base && lineage.base !== remote.short ? lineage.base : null;
    const comparedTo = remote.parent ?? (remote.isDefault ? null : localBase);
    const baseRef = remote.parent ? `refs/remotes/${remote.parent}` : comparedTo ? `refs/heads/${comparedTo}` : null;
    const forkSha = baseRef ? await this.#mergeBase(baseRef, ref) : null;
    const range = forkSha ? [`${forkSha}..${ref}`] : [ref];
    const [total, commits, scan, tip, fork, stat, merged] = await Promise.all([
      this.#count(range),
      this.#log(range, COMMIT_LIMIT),
      this.#log(range, AUTHOR_SCAN_LIMIT),
      this.#commit(ref),
      forkSha ? this.#commit(forkSha) : null,
      forkSha ? this.#shortstat(forkSha, ref) : null,
      baseRef ? this.#mergedInto(ref, baseRef) : false,
    ]);
    return {
      kind: 'remote',
      name: remote.name,
      short: remote.short,
      remote: remote.remote,
      isDefault: remote.isDefault,
      trackedBy: remote.trackedBy,
      parent: remote.parent,
      parentSource: remote.parentSource,
      aheadOfParent: remote.aheadOfParent,
      behindParent: remote.behindParent,
      children: remote.children,
      merged,
      comparedTo,
      fork,
      stat,
      tip,
      commits,
      totalCommits: total,
      firstCommit: forkSha ? scan.at(-1) ?? null : null,
      authors: this.#authors(scan),
      authorsComplete: total <= AUTHOR_SCAN_LIMIT,
    };
  }

  async #parentOf(name, { nameSet, base, upstreams, headLog, earlier, rank }) {
    const log = await this.#reflog(`refs/heads/${name}`);
    const created = this.#creation(name, log, headLog);
    if (name === base) return { parent: null, source: null, created };
    const recorded = this.#resolveSource(created?.from, { name, nameSet, upstreams });
    if (recorded) return { parent: recorded, source: 'reflog', created };
    const inferred = await this.#infer(name, earlier, rank, { refOf: (other) => `refs/heads/${other}`, namespace: 'refs/heads' });
    return { parent: inferred, source: inferred ? 'history' : null, created };
  }

  #creation(name, log, headLog) {
    const oldest = log.at(-1);
    if (!oldest) return null;
    const created = { time: oldest.time, by: oldest.name || null, email: oldest.email || null, how: oldest.subject, from: null };
    const match = /^branch: Created from (.+)$/.exec(oldest.subject);
    if (match) created.from = match[1];
    else if (/^clone: from /.test(oldest.subject)) created.how = 'Created by cloning the repository';
    if (created.from === 'HEAD') {
      const names = new Set([name, ...log.map((entry) => /^Branch: renamed refs\/heads\/(.+) to refs\/heads\/.+$/i.exec(entry.subject)?.[1]).filter(Boolean)]);
      const moves = headLog
        .map((entry) => ({ ...entry, move: /^checkout: moving from (.+) to (.+)$/.exec(entry.subject) }))
        .filter((entry) => entry.move && names.has(entry.move[2]) && entry.time >= created.time);
      const switched = moves.at(-1);
      created.from = switched ? switched.move[1] : null;
    }
    return created;
  }

  #resolveSource(from, { name, nameSet, upstreams }) {
    if (!from || from === name) return null;
    const short = from.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, '');
    if (short !== name && nameSet.has(short)) return short;
    const local = upstreams.get(short);
    if (local && local !== name) return local;
    return null;
  }

  async #infer(name, earlier, rank, { refOf, namespace }) {
    const others = earlier;
    if (!others.length) return null;
    const ref = refOf(name);
    const unique = await this.#git.run(['rev-list', '--topo-order', '--reverse', ref, '--not', ...others.map(refOf)]);
    const oldest = unique.stdout.split('\n').find(Boolean);
    let fork = ref;
    if (oldest) {
      const parent = await this.#git.run(['rev-parse', '--verify', '--quiet', `${oldest}^`]);
      if (parent.code !== 0) return null;
      fork = parent.stdout.trim();
    }
    const containing = await this.#git.run(['for-each-ref', '--format=%(refname)', '--contains', fork, namespace]);
    const byRef = new Map(others.map((other) => [refOf(other), other]));
    const candidates = containing.stdout.split('\n').map((full) => byRef.get(full)).filter(Boolean);
    if (!candidates.length) return null;
    const scored = await mapLimit(candidates, CONCURRENCY, async (candidate) => ({ candidate, distance: await this.#count([`${fork}..${refOf(candidate)}`]) }));
    scored.sort((a, b) => a.distance - b.distance || rank.get(a.candidate) - rank.get(b.candidate));
    return scored[0].candidate;
  }

  #authors(commits) {
    const byEmail = new Map();
    for (const commit of commits) {
      const key = commit.email.toLowerCase() || commit.author;
      const entry = byEmail.get(key) ?? { name: commit.author, email: commit.email, commits: 0, last: 0 };
      entry.commits += 1;
      entry.last = Math.max(entry.last, commit.date);
      byEmail.set(key, entry);
    }
    return [...byEmail.values()].sort((a, b) => b.commits - a.commits || b.last - a.last);
  }

  async #reflog(ref) {
    const result = await this.#git.run(['log', '-g', '--date=unix', `--format=%gd${'%x1f'}%gs${'%x1f'}%gn${'%x1f'}%ge`, ref, '--']);
    return result.code === 0 ? parseReflog(result.stdout) : [];
  }

  async #log(range, limit) {
    const result = await this.#git.run(['log', `--max-count=${limit}`, `--format=${COMMIT_FORMAT}`, ...range, '--']);
    return result.code === 0 ? parseCommits(result.stdout) : [];
  }

  async #commit(ref) {
    const [commit] = await this.#log([ref], 1);
    return commit ?? null;
  }

  async #count(range) {
    const result = await this.#git.run(['rev-list', '--count', ...range, '--']);
    return result.code === 0 ? Number(result.stdout.trim()) || 0 : 0;
  }

  async #leftRight(left, right) {
    const result = await this.#git.run(['rev-list', '--left-right', '--count', `${left}...${right}`, '--']);
    if (result.code !== 0) return null;
    const [l, r] = result.stdout.trim().split(/\s+/).map(Number);
    return { left: l || 0, right: r || 0 };
  }

  async #mergeBase(a, b) {
    const result = await this.#git.run(['merge-base', a, b]);
    return result.code === 0 ? result.stdout.trim() || null : null;
  }

  async #isAncestor(a, b) {
    return (await this.#git.run(['merge-base', '--is-ancestor', a, b])).code === 0;
  }

  async #mergedInto(ref, parentRef) {
    const [tip, parentTip] = await Promise.all([this.#resolve(ref), this.#resolve(parentRef)]);
    if (!tip || tip === parentTip || !(await this.#isAncestor(tip, parentTip))) return false;
    const walk = await this.#git.run(['rev-list', '--first-parent', `${tip}..${parentTip}`, '--']);
    const last = walk.stdout.split('\n').filter(Boolean).at(-1);
    if (!last) return false;
    return (await this.#resolve(`${last}^1`)) !== tip;
  }

  async #resolve(ref) {
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  async #shortstat(from, to) {
    const result = await this.#git.run(['diff', '--shortstat', from, to, '--']);
    const text = result.stdout;
    const pick = (pattern) => Number(pattern.exec(text)?.[1] ?? 0);
    return { files: pick(/(\d+) files? changed/), insertions: pick(/(\d+) insertions?/), deletions: pick(/(\d+) deletions?/) };
  }
}
