import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { StagingDirectory, worktreeId } from './directory.js';

/**
 * After a repository was moved, re-attaches the staging areas stored for its old location
 * to the repository at its new location.
 */
export class StagingRelocation {
  #repo;

  /** @param {{ root: string, commonDir: string, id: string, git?: object }} repo the main working tree */
  constructor(repo) {
    this.#repo = repo;
  }

  /**
   * Adopt the main working tree's areas (`oldRoot` → the repository) and those of its
   * linked worktrees (`worktrees`: each linked worktree's old and new root; equal when only
   * the main working tree moved).
   *
   * Staging directories are recognized by their owner record or, for those created before
   * owners were recorded, by the id the working tree had at its old location.
   *
   * @param {string} oldRoot
   * @param {{ worktrees?: { from: string, to: string }[] }} [options]
   * @returns {{ adopted: string[], blocked: string[] }} adopted: area names (worktree areas
   *   as "name (worktree <root>)"); blocked: why old staging areas could not be attached.
   */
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
      // null: created before owners were recorded
      owners.set(entry.name, new StagingDirectory(path.join(base, entry.name)).owner());
    }

    const moves = [
      { from: oldRoot, to: repo.root, target: StagingDirectory.of(repo), label: (name) => name, byOwner: true },
      ...worktrees.map(({ from, to }) => ({
        from,
        to,
        target: new StagingDirectory(path.join(base, worktreeId(repo.commonDir, to))),
        label: (name) => `${name} (worktree ${to})`,
        // A linked worktree that did not move keeps its root: only the id tells old from new.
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
