import { UsageError, WorkflowError } from '../utils/errors.js';

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const ACTIONS = new Set(['pick', 'reword', 'squash', 'fixup', 'drop']);
const LIMIT = 300;
const MIN_GIT = [2, 40];

function parseCommit(raw) {
  const split = raw.indexOf('\n\n');
  const head = split < 0 ? raw : raw.slice(0, split);
  const message = split < 0 ? '' : raw.slice(split + 2);
  const parents = [];
  let author = null;
  for (const line of head.split('\n')) {
    if (line.startsWith('parent ')) parents.push(line.slice(7));
    const match = /^author (.*) <(.*)> (\d+ [+-]\d{4})$/.exec(line);
    if (match) author = { name: match[1], email: match[2], date: match[3] };
  }
  return { parents, author, message };
}

function cleanMessage(text) {
  const message = typeof text === 'string' ? text.replace(/\r\n/g, '\n').replace(/\s+$/, '') : '';
  if (!message.trim()) throw new UsageError('Every reworded or squashed commit needs a message.');
  if (message.includes('\0')) throw new UsageError('Commit messages cannot contain NUL characters.');
  return `${message}\n`;
}

export class HistoryRewriteService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  async #supported() {
    const output = await this.#repo.git.output(['version']);
    const [major, minor] = (/(\d+)\.(\d+)/.exec(output) ?? []).slice(1).map(Number);
    return major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]);
  }

  async #guard() {
    const branch = await this.#repo.currentBranch();
    if (!branch) throw new WorkflowError('Switch to a branch first.', { hint: 'History can only be edited on a branch, not on a detached commit.' });
    const operation = this.#repo.operationInProgress();
    if (operation) throw new WorkflowError(`A ${operation} is in progress.`, { hint: 'Finish or abort it first.' });
    if (this.#repo.bisect.active()) throw new WorkflowError('A bisect is running.', { hint: 'End the bisect first.' });
    const head = await this.#repo.headCommit();
    return { branch, head };
  }

  async #range(base, head) {
    if (typeof base !== 'string' || !SHA.test(base)) throw new UsageError('Choose the commit to start after.');
    const ancestor = await this.#repo.git.run(['merge-base', '--is-ancestor', base, head]);
    if (ancestor.code !== 0 || base === head) throw new WorkflowError('Choose an older commit on the current branch.');
    const merges = await this.#repo.git.output(['rev-list', '--merges', `${base}..${head}`]);
    if (merges.trim()) throw new WorkflowError('This part of the history contains merge commits, which cannot be edited here.', { hint: 'Start after the last merge commit.' });
    const shas = (await this.#repo.git.output(['rev-list', '--reverse', `${base}..${head}`])).split('\n').filter(Boolean);
    if (shas.length > LIMIT) throw new WorkflowError(`Edit at most ${LIMIT} commits at a time.`, { hint: 'Start from a more recent commit.' });
    return shas;
  }

  async #read(sha) {
    return parseCommit(await this.#repo.git.output(['cat-file', 'commit', sha], { trim: false }));
  }

  async plan({ base }) {
    const { branch, head } = await this.#guard();
    const shas = await this.#range(base, head);
    const { published } = await this.#repo.history.publishedCommits(shas);
    const remote = new Set(published.map((entry) => entry.sha));
    const commits = [];
    for (const sha of shas) {
      const commit = await this.#read(sha);
      const [short, date] = (await this.#repo.git.output(['show', '-s', '--format=%h%x1f%aI', sha])).split('\x1f');
      commits.push({ sha, short, subject: commit.message.split('\n')[0], message: commit.message.replace(/\n+$/, ''), author: commit.author?.name ?? '', date, published: remote.has(sha) });
    }
    return { branch, head, base, commits, supported: await this.#supported() };
  }

  #validate(steps, shas) {
    if (!Array.isArray(steps) || steps.length !== shas.length) throw new WorkflowError('The commit list changed since it was shown.', { hint: 'Open the editor again.' });
    const seen = new Set();
    for (const step of steps) {
      if (!step || typeof step.sha !== 'string' || !shas.includes(step.sha) || seen.has(step.sha)) throw new WorkflowError('The commit list changed since it was shown.', { hint: 'Open the editor again.' });
      if (!ACTIONS.has(step.action)) throw new UsageError('Each commit must be picked, reworded, squashed, fixed up or dropped.');
      seen.add(step.sha);
    }
    const kept = steps.filter((step) => step.action !== 'drop');
    if (!kept.length) throw new UsageError('Keep at least one commit. To remove them all, use Reset to here instead.');
    if (kept[0].action === 'squash' || kept[0].action === 'fixup') throw new UsageError('The first kept commit cannot be squashed or fixed up, because there is nothing before it to combine with.');
  }

  async #commitTree(tree, parent, message, author) {
    const sign = (await this.#repo.configValue('commit.gpgSign')) === 'true' ? ['-S'] : [];
    const git = this.#repo.git.withEnv({ GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: author.date });
    const result = await git.run(['commit-tree', ...sign, tree, '-p', parent, '-F', '-'], { input: message });
    if (result.code !== 0) throw new WorkflowError(`Could not create a commit: ${result.stderr.trim()}`);
    return result.stdout.trim();
  }

  async #replay(sha, onto, subject) {
    const commit = await this.#read(sha);
    const result = await this.#repo.git.run(['merge-tree', '--write-tree', '--no-messages', '--name-only', `--merge-base=${commit.parents[0]}`, onto, sha]);
    if (result.code === 1) {
      const files = result.stdout.split('\n').slice(1).filter(Boolean).slice(0, 10);
      throw new WorkflowError(`“${subject}” conflicts with the commits before it in the new order, so nothing was changed.`, { hint: files.length ? `Conflicting files: ${files.join(', ')}. Try a different order, or keep this commit where it was.` : 'Try a different order.' });
    }
    if (result.code !== 0) throw new WorkflowError(`Could not replay “${subject}”: ${result.stderr.trim()}`);
    return { tree: result.stdout.split('\n')[0].trim(), commit };
  }

  async apply({ base, head: expected, steps, backup = true }) {
    if (!(await this.#supported())) throw new WorkflowError('Editing history needs Git 2.40 or newer.', { hint: 'Update Git, then try again.' });
    const { branch, head } = await this.#guard();
    if (expected !== head) throw new WorkflowError('The branch changed since the editor was opened, so nothing was changed.', { hint: 'Open the editor again.' });
    const shas = await this.#range(base, head);
    this.#validate(steps, shas);
    const dirty = await this.#repo.git.output(['status', '--porcelain', '--untracked-files=no']);
    if (dirty.trim()) throw new WorkflowError('Commit or stash your changes before editing history.', { hint: 'Editing history rewrites the files in your working tree.' });

    let tip = base;
    let tipInfo = null;
    let unchanged = true;
    const created = [];
    for (const step of steps) {
      if (step.action === 'drop') {
        unchanged = false;
        continue;
      }
      const original = await this.#read(step.sha);
      const subject = original.message.split('\n')[0];
      if (step.action === 'squash' || step.action === 'fixup') {
        const { tree } = await this.#replay(step.sha, tip, subject);
        const message = step.action === 'squash' ? cleanMessage(step.message) : tipInfo.message;
        tip = await this.#commitTree(tree, tipInfo.parent, message, tipInfo.author);
        tipInfo = { ...tipInfo, message };
        created[created.length - 1] = tip;
        unchanged = false;
        continue;
      }
      const message = step.action === 'reword' ? cleanMessage(step.message) : original.message;
      if (unchanged && original.parents[0] === tip && message === original.message) {
        tip = step.sha;
      } else {
        const { tree } = await this.#replay(step.sha, tip, subject);
        tip = await this.#commitTree(tree, tip, message, original.author);
        unchanged = false;
      }
      tipInfo = { parent: (await this.#read(tip)).parents[0], message, author: original.author };
      created.push(tip);
    }

    if (tip === head) return { changed: false, branch, commits: created.length };
    if ((await this.#repo.headCommit()) !== head) throw new WorkflowError('The branch changed while the new history was being built, so nothing was changed.');
    let backupName = null;
    if (backup) {
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
      backupName = `${branch}-backup-${stamp}`;
      const made = await this.#repo.git.run(['branch', '--no-track', '--', backupName, head]);
      if (made.code !== 0) throw new WorkflowError(`Could not create the backup branch, so nothing was changed: ${made.stderr.trim()}`);
    }
    const moved = await this.#repo.git.run(['reset', '--keep', tip]);
    if (moved.code !== 0) throw new WorkflowError(`Could not move ${branch} to the new history: ${moved.stderr.trim()}`, { hint: backupName ? `Your previous history is on ${backupName}.` : undefined });
    return { changed: true, branch, old: head, new: tip, commits: created.length, backup: backupName };
  }
}
