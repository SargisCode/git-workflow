import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowError } from '../utils/errors.js';
import { IndexEntries } from './index-entries.js';

export function touchedPaths(file) {
  const paths = [file.path.raw.toString('latin1')];
  if (file.originalPath && file.status === 'R') paths.push(file.originalPath.raw.toString('latin1'));
  return paths;
}

const commitArgs = (paragraphs) => ['commit', ...paragraphs.flatMap((paragraph) => ['-m', paragraph])];

export class CommitService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  create(paragraphs) {
    return this.#repo.git.interactive(commitArgs(paragraphs));
  }

  runNative(args) {
    return this.#repo.git.interactive(args);
  }

  async last() {
    const result = await this.#repo.git.run(['log', '-1', '--format=%h%x00%s']);
    if (result.code !== 0) return null;
    const [sha, subject] = result.stdout.trim().split('\0');
    return { sha, subject };
  }

  async identityProblem() {
    for (const variable of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
      const result = await this.#repo.git.run(['var', variable]);
      if (result.code !== 0) {
        return result.stderr.trim().split('\n').filter(Boolean).pop() || `${variable} is not set`;
      }
    }
    return null;
  }

  async signingFormat() {
    if ((await this.#repo.configValue('commit.gpgsign'))?.toLowerCase() !== 'true') return null;
    return (await this.#repo.configValue('gpg.format')) ?? 'openpgp';
  }

  async commitSelected(files, paragraphs, { head }) {
    const selected = new Set(files.flatMap(touchedPaths));
    const directory = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-index-'));
    const temp = this.#repo.git.withEnv({ GIT_INDEX_FILE: path.join(directory, 'index') });
    const tempEntries = new IndexEntries(temp);
    const realEntries = new IndexEntries(this.#repo.git);
    try {
      await temp.check(head ? ['read-tree', head] : ['read-tree', '--empty']);
      const real = await realEntries.list();
      const chosen = new Map();
      for (const file of selected) {
        const entry = real.get(file);
        if (entry && !entry.endsWith(' 0')) {
          throw new WorkflowError(`${file} has unresolved conflicts; it cannot be committed.`);
        }
        chosen.set(file, entry ?? null);
      }
      await tempEntries.write(chosen);

      const nothing = await temp.run(['diff', '--cached', '--quiet', '--ignore-submodules=none']);
      if (nothing.code === 0) {
        throw new WorkflowError('The selected files have no staged changes; nothing was committed.');
      }

      const before = await tempEntries.list();
      const result = await temp.interactive(commitArgs(paragraphs));
      if (result.code !== 0) return { code: result.code, stderr: result.stderr, synced: 0 };

      const after = await tempEntries.list();
      const current = await realEntries.list();
      const sync = new Map();
      for (const file of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(file) === after.get(file)) continue;
        if (current.get(file) !== real.get(file)) continue;
        sync.set(file, after.get(file) ?? null);
      }
      if (sync.size) await realEntries.write(sync);
      return { code: 0, stderr: result.stderr, synced: sync.size };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
