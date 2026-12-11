import { createHash } from 'node:crypto';
import { GitError } from '../utils/errors.js';
import { parseNameStatus, parseStatusV2, splitNul } from './status.js';

export class GitIndex {
  #git;

  constructor(git) {
    this.#git = git;
  }

  async status(pathspecs = []) {
    const stdout = await this.#git.output(
      ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignored=no', '--', ...pathspecs],
      { encoding: 'buffer' },
    );
    return parseStatusV2(stdout);
  }

  async stage(entries) {
    if (entries.length === 0) return;
    const input = Buffer.concat(entries.flatMap((entry) => [entry.path.raw, Buffer.from([0])]));
    const args = ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'];
    const result = await this.#git.run(args, { input });
    if (result.code === 0) return;
    const stderr = result.stderr.trim();
    let hint;
    if (/index\.lock/.test(stderr)) {
      hint = 'Another Git process is using this repository. Wait for it to finish; remove .git/index.lock only if no Git process is running.';
    } else if (/did not match any files/.test(stderr)) {
      hint = 'Files changed while the preview was shown. Run "git add ." again to refresh the list.';
    }
    throw new GitError(`Staging failed; the index was not changed. ${stderr}`, { args, code: result.code, stderr, hint });
  }

  async hasStagedChanges() {
    return this.#quiet(['diff', '--cached', '--quiet', '--ignore-submodules=none'], { differs: true });
  }

  async stagedChangesAreWhitespaceOnly() {
    return this.#quiet(['diff', '--cached', '--quiet', '--ignore-all-space', '--ignore-blank-lines'], { differs: false });
  }

  async stagedFiles(pathspecs = []) {
    const stdout = await this.#git.output(['diff', '--cached', '--name-status', '-z', '-M', '--', ...pathspecs], {
      encoding: 'buffer',
    });
    return parseNameStatus(stdout);
  }

  async unmergedPaths(pathspecs = []) {
    const stdout = await this.#git.output(['diff', '--name-only', '--diff-filter=U', '-z', '--', ...pathspecs], {
      encoding: 'buffer',
    });
    return [...new Set(stdout.toString('utf8').split('\0').filter(Boolean))];
  }

  async stagedNumstat() {
    const stdout = await this.#git.output(['diff', '--cached', '--numstat', '-z', '-M'], { encoding: 'buffer' });
    const fields = splitNul(stdout);
    const stats = new Map();
    for (let i = 0; i < fields.length; i += 1) {
      const [added, deleted, inlinePath = ''] = fields[i].toString('utf8').split('\t');
      let file = inlinePath;
      if (inlinePath === '') {
        file = fields[i + 2]?.toString('utf8') ?? '';
        i += 2;
      }
      const binary = added === '-' && deleted === '-';
      stats.set(file, { added: binary ? null : Number(added), deleted: binary ? null : Number(deleted), binary });
    }
    return stats;
  }

  async fingerprint() {
    const raw = await this.#git.output(
      ['diff', '--cached', '--raw', '-z', '--no-renames', '--full-index', '--ignore-submodules=none'],
      { encoding: 'buffer' },
    );
    return createHash('sha256').update(raw).digest('hex');
  }

  async #quiet(args, { differs }) {
    const result = await this.#git.run(args);
    if (result.code === 0) return !differs;
    if (result.code === 1) return differs;
    throw new GitError(`Could not inspect staged changes: ${result.stderr.trim()}`, { code: result.code });
  }
}
