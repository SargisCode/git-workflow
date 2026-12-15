import { UsageError, WorkflowError } from '../utils/errors.js';

const PARENT = 'gwparent';
const BASE = 'gwbase';
const QUIET_EDITOR = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' };

export class StackService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #config(variable) {
    const result = await this.#git.run(['config', '--local', '--get-regexp', String.raw`^branch\..*\.${variable}$`]);
    const map = new Map();
    if (result.code !== 0) return map;
    for (const line of result.stdout.split('\n')) {
      const space = line.indexOf(' ');
      if (space < 0) continue;
      const key = line.slice(0, space);
      map.set(key.slice('branch.'.length, -(variable.length + 1)), line.slice(space + 1).trim());
    }
    return map;
  }

  async #locals() {
    const out = await this.#git.output(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    return new Set(out.split('\n').filter(Boolean));
  }

  async list() {
    const [parents, bases, locals] = await Promise.all([this.#config(PARENT), this.#config(BASE), this.#locals()]);
    const members = [...parents.entries()].filter(([branch]) => locals.has(branch)).map(([branch, parent]) => ({ branch, parent, base: bases.get(branch) ?? null, parentExists: locals.has(parent) }));
    return { members };
  }

  async set({ branch, parent = null }) {
    const locals = await this.#locals();
    if (typeof branch !== 'string' || !locals.has(branch)) throw new UsageError('Choose a local branch.');
    if (parent === null) {
      await this.#git.run(['config', '--local', '--unset', `branch.${branch}.${PARENT}`]);
      await this.#git.run(['config', '--local', '--unset', `branch.${branch}.${BASE}`]);
      return { branch, parent: null };
    }
    if (typeof parent !== 'string' || !locals.has(parent)) throw new UsageError('Stack it on a local branch.');
    if (parent === branch) throw new UsageError('A branch cannot be stacked on itself.');
    const { members } = await this.list();
    const parentOf = new Map(members.map((entry) => [entry.branch, entry.parent]));
    for (let cursor = parent; cursor; cursor = parentOf.get(cursor)) {
      if (cursor === branch) throw new UsageError(`"${parent}" is already stacked on "${branch}", so this would make a loop.`);
    }
    const base = parentOf.has(parent) ? (members.find((entry) => entry.branch === parent).base ?? parent) : parent;
    await this.#check(['config', '--local', `branch.${branch}.${PARENT}`, parent], 'Could not save the stack');
    await this.#check(['config', '--local', `branch.${branch}.${BASE}`, base], 'Could not save the stack');
    return { branch, parent, base };
  }

  async stackOf(branch) {
    const { members } = await this.list();
    const byName = new Map(members.map((entry) => [entry.branch, entry]));
    if (!byName.has(branch) && !members.some((entry) => entry.parent === branch)) return [];
    let root = branch;
    const seen = new Set([root]);
    while (byName.has(root) && byName.has(byName.get(root).parent) && !seen.has(byName.get(root).parent)) {
      root = byName.get(root).parent;
      seen.add(root);
    }
    const order = [];
    const queue = byName.has(root) ? [root] : members.filter((entry) => entry.parent === root).map((entry) => entry.branch);
    while (queue.length) {
      const next = queue.shift();
      if (order.includes(next)) continue;
      order.push(next);
      for (const entry of members) if (entry.parent === next) queue.push(entry.branch);
    }
    return order.map((name) => byName.get(name));
  }

  async plan({ branch }) {
    const current = await this.#repo.currentBranch();
    const target = branch ?? current;
    const stack = await this.stackOf(target);
    if (!stack.length) throw new UsageError(`"${target}" is not part of a stack.`, { hint: 'Stack a branch on another one first, from its details in Branches or when you create it.' });
    const members = new Set(stack.map((entry) => entry.branch));
    const steps = [];
    const moving = new Set();
    for (const entry of stack) {
      const step = await this.#step(entry, members);
      if (step.upToDate && moving.has(step.parent)) Object.assign(step, { upToDate: false, needsForce: Boolean(step.upstream), follows: step.parent });
      if (!step.upToDate && !step.blocked) moving.add(step.branch);
      steps.push(step);
    }
    return { branch: target, current, steps, needsForce: steps.filter((step) => step.needsForce).map((step) => step.branch) };
  }

  async #likelyConflicts(onto, from, branch) {
    const tip = (await this.#git.output(['rev-parse', onto])).trim();
    const result = await this.#git.run(['merge-tree', '--write-tree', '--no-messages', '--name-only', `--merge-base=${from}`, tip, branch]);
    if (result.code !== 1) return [];
    return result.stdout.split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
  }

  async #step(entry, members) {
    const trunk = entry.base ?? (members.has(entry.parent) ? null : entry.parent);
    const trunkRef = trunk ? await this.#latest(trunk) : null;
    let newParent = entry.parent;
    let onto = members.has(entry.parent) ? entry.parent : await this.#latest(entry.parent);
    let reason = null;
    if (!entry.parentExists) {
      if (!trunkRef) return { branch: entry.branch, parent: entry.parent, blocked: `Its parent "${entry.parent}" was deleted and no base branch is known.` };
      newParent = trunk;
      onto = trunkRef;
      reason = 'deleted';
    } else if (members.has(entry.parent) && trunkRef && (await this.#merged(trunkRef, entry.parent, entry.branch))) {
      newParent = trunk;
      onto = trunkRef;
      reason = 'merged';
    }
    const from = entry.parentExists ? await this.#forkPoint(entry.parent, entry.branch) : await this.#mergeBase(onto, entry.branch);
    const commits = from ? Number(await this.#git.output(['rev-list', '--count', `${from}..${entry.branch}`])) : 0;
    const upToDate = reason === null && (await this.#isAncestor(onto, entry.branch));
    const upstream = (await this.#git.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${entry.branch}@{upstream}`])).stdout.trim() || null;
    const conflicts = !upToDate && from ? await this.#likelyConflicts(onto, from, entry.branch) : [];
    return { branch: entry.branch, parent: entry.parent, newParent, onto, from, reason, commits, upToDate, upstream, needsForce: !upToDate && Boolean(upstream), conflicts };
  }

  async #latest(name) {
    const upstream = (await this.#git.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${name}@{upstream}`])).stdout.trim();
    if (upstream && (await this.#isAncestor(name, upstream))) return upstream;
    return name;
  }

  async #merged(trunkRef, parent, child) {
    const base = await this.#mergeBase(trunkRef, child);
    if (!base || (await this.#isAncestor(parent, base))) return false;
    const result = await this.#git.run(['merge-tree', '--write-tree', '--no-messages', trunkRef, parent]);
    if (result.code !== 0) return false;
    const merged = result.stdout.split('\n')[0].trim();
    return merged === (await this.#git.output(['rev-parse', `${trunkRef}^{tree}`])).trim();
  }

  async #restackOne(branch, members, { git, stamp, backups }) {
    const entry = (await this.list()).members.find((member) => member.branch === branch);
    if (!entry) return null;
    const step = await this.#step(entry, members);
    if (step.upToDate) return null;
    const backup = `${step.branch}-backup-${stamp}`;
    await this.#check(['branch', '--no-track', '--', backup, step.branch], `Could not back up "${step.branch}"`);
    backups.push(backup);
    const result = await git.run(['rebase', '--onto', step.onto, step.from, step.branch]);
    if (result.code !== 0) {
      if (this.#repo.operationInProgress()) return { stopped: { branch: step.branch, onto: step.onto }, conflicts: await this.#repo.conflicts.summary() };
      const reason = result.stderr.trim().split('\n').pop() || `exit code ${result.code}`;
      throw new WorkflowError(`Could not restack "${step.branch}": ${reason}`, { hint: `Its previous version is on ${backup}.` });
    }
    if (step.reason) await this.set({ branch: step.branch, parent: step.newParent });
    return { branch: step.branch, onto: step.onto, reason: step.reason, published: Boolean(step.upstream) };
  }

  async restack({ branch }) {
    if (this.#repo.operationInProgress()) throw new WorkflowError(`A ${this.#repo.operationInProgress()} is in progress.`, { hint: 'Finish or abort it first; then restack again to do the remaining branches.' });
    const dirty = await this.#git.output(['status', '--porcelain', '--untracked-files=no']);
    if (dirty.trim()) throw new WorkflowError('Commit or stash your changes before restacking.', { hint: 'Restacking checks out each branch of the stack in turn.' });
    const plan = await this.plan({ branch });
    const blocked = plan.steps.find((step) => step.blocked);
    if (blocked) throw new WorkflowError(`Cannot restack "${blocked.branch}": ${blocked.blocked}`);
    const original = plan.current;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const moved = [];
    const backups = [];
    const git = this.#git.withEnv(QUIET_EDITOR);
    const members = new Set(plan.steps.map((item) => item.branch));
    for (const [index, planned] of plan.steps.entries()) {
      const outcome = await this.#restackOne(planned.branch, members, { git, stamp, backups });
      if (outcome?.stopped) return { moved, backups, ...outcome, remaining: plan.steps.slice(index + 1).map((entry) => entry.branch) };
      if (outcome) moved.push(outcome);
    }
    if (original && (await this.#repo.currentBranch()) !== original && (await this.#locals()).has(original)) await this.#check(['switch', original], `Restacked, but could not switch back to "${original}"`);
    return { moved, backups, stopped: null };
  }

  async push({ branches }) {
    if (!Array.isArray(branches) || !branches.length) throw new UsageError('Choose the branches to push.');
    const locals = await this.#locals();
    const results = [];
    for (const branch of branches) {
      if (typeof branch !== 'string' || !locals.has(branch)) throw new UsageError(`There is no branch "${branch}".`);
      const target = await this.#repo.remotes.pushTarget(branch);
      if (!target) {
        results.push({ branch, pushed: false, reason: 'not published' });
        continue;
      }
      const lease = (await this.#git.run(['rev-parse', '--verify', '--quiet', target.tracking])).stdout.trim();
      const args = ['push', '--porcelain', `--force-with-lease=${target.ref}:${lease}`, target.remote, `refs/heads/${branch}:${target.ref}`];
      const result = await this.#git.run(args);
      results.push(result.code === 0 ? { branch, pushed: true, remote: target.remote, ref: target.ref.slice('refs/heads/'.length) } : { branch, pushed: false, reason: /stale info|rejected/i.test(`${result.stdout}\n${result.stderr}`) ? 'someone pushed to it since your last fetch' : (result.stderr.trim().split('\n').pop() || `exit code ${result.code}`) });
    }
    return { results };
  }

  async #forkPoint(parent, branch) {
    const fork = await this.#git.run(['merge-base', '--fork-point', parent, branch]);
    if (fork.code === 0 && fork.stdout.trim()) return fork.stdout.trim();
    return this.#mergeBase(parent, branch);
  }

  async #mergeBase(a, b) {
    const result = await this.#git.run(['merge-base', a, b]);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  async #isAncestor(ancestor, descendant) {
    return (await this.#git.run(['merge-base', '--is-ancestor', ancestor, descendant])).code === 0;
  }

  async #check(args, failure) {
    const result = await this.#git.run(args);
    const reason = result.stderr.trim() || `exit code ${result.code}`;
    if (result.code !== 0) throw new WorkflowError(`${failure}: ${reason}`);
    return result;
  }
}
