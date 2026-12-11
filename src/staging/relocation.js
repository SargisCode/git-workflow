import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { StagingDirectory, worktreeId } from './directory.js';

export class StagingRelocation {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  adopt(oldRoot, { worktrees = [] } = {}) {
    const repo = this.#repo;
    const base = StagingDirectory.baseFor(repo);
    const adopted = [];
    const blocked = [];
    if (!existsSync(base)) return { adopted, blocked };
    const oldCommon = path.join(oldRoot, '.git');
    const owners = new Map();
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      owners.set(entry.name, new StagingDirectory(path.join(base, entry.name)).owner());
    }

    const moves = [
      { from: oldRoot, to: repo.root, target: StagingDirectory.of(repo), label: (name) => name, byOwner: true },
      ...worktrees.map(({ from, to }) => ({
        from,
        to,
        target: new StagingDirectory(path.join(base, worktreeId(repo.commonDir, to))),
        label: (name) => `${name} (worktree ${to})`,
        byOwner: false,
      })),
    ];
    for (const move of moves) {
      const oldId = worktreeId(oldCommon, move.from);
      const source = [...owners].find(([name, owner]) => {
        if (path.join(base, name) === move.target.path) return false;
        if (name === oldId) return true;
        return move.byOwner && owner === move.from;
      });
      if (!source) continue;
      const reason = new StagingDirectory(path.join(base, source[0])).moveTo(move.target, move.to);
      if (reason) blocked.push(reason);
      else adopted.push(...move.target.areas().map(move.label));
      owners.delete(source[0]);
    }
    return { adopted, blocked };
  }
}
