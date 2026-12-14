import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError, WorkflowError } from '../utils/errors.js';

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const VERDICTS = new Set(['good', 'bad', 'skip']);
const FIELD = '\x1f';

function steps(count) {
  return count <= 1 ? 0 : Math.ceil(Math.log2(count));
}

export class BisectService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  active() {
    return existsSync(path.join(this.#repo.gitDir, 'BISECT_START'));
  }

  async #commit(rev) {
    const result = await this.#repo.git.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  async #describe(shas) {
    if (!shas.length) return [];
    const output = await this.#repo.git.output(['show', '-s', '--no-walk=unsorted', `--format=%H${FIELD}%h${FIELD}%s${FIELD}%an${FIELD}%aI`, ...shas]);
    return output
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, short, subject, author, date] = line.split(FIELD);
        return { sha, short, subject, author, date };
      });
  }

  async #refs(prefix) {
    const output = await this.#repo.git.output(['for-each-ref', '--format=%(objectname)', prefix]);
    return output.split('\n').filter(Boolean);
  }

  async status() {
    if (!this.active()) return { active: false };
    const startedFrom = readFileSync(path.join(this.#repo.gitDir, 'BISECT_START'), 'utf8').trim();
    const [bad] = await this.#refs('refs/bisect/bad');
    const good = await this.#refs('refs/bisect/good-*');
    const skipped = await this.#refs('refs/bisect/skip-*');
    const head = await this.#repo.headCommit();
    let candidates = [];
    if (bad && good.length) {
      const output = await this.#repo.git.output(['rev-list', bad, '--not', ...good]);
      candidates = output.split('\n').filter(Boolean);
    }
    const open = candidates.filter((sha) => !skipped.includes(sha));
    const found = bad && good.length && candidates.length === 1 ? bad : null;
    const onlySkipped = Boolean(!found && bad && good.length && candidates.length > 1 && open.length <= 1);
    const [current] = head ? await this.#describe([head]) : [];
    const [culprit] = found ? await this.#describe([found]) : [];
    const suspects = onlySkipped ? await this.#describe(candidates.slice(0, 50)) : [];
    let estimate = { remaining: Math.max(open.length - 1, 0), steps: steps(open.length) };
    if (!found && !onlySkipped && bad && good.length) {
      const vars = await this.#repo.git.run(['rev-list', '--bisect-vars', bad, '--not', ...good]);
      const value = (name) => Number(new RegExp(`^${name}=(\\d+)$`, 'm').exec(vars.stdout)?.[1]);
      if (vars.code === 0 && Number.isFinite(value('bisect_nr')) && Number.isFinite(value('bisect_steps'))) estimate = { remaining: value('bisect_nr'), steps: value('bisect_steps') };
    }
    const log = await this.#repo.git.run(['bisect', 'log']);
    return {
      active: true,
      startedFrom: startedFrom.replace(/^refs\/heads\//, ''),
      bad: bad ?? null,
      good,
      skipped,
      current: current ?? null,
      remaining: found || onlySkipped ? 0 : estimate.remaining,
      steps: found || onlySkipped ? 0 : estimate.steps,
      culprit: culprit ?? null,
      suspects,
      log: log.code === 0 ? log.stdout.split('\n').filter((line) => line.startsWith('git bisect ')) : [],
    };
  }

  async start({ bad, good }) {
    if (this.active()) throw new WorkflowError('A bisect is already running.', { hint: 'Finish it or reset it first.' });
    const operation = this.#repo.operationInProgress();
    if (operation) throw new WorkflowError(`A ${operation} is in progress.`, { hint: 'Finish or abort it before starting a bisect.' });
    if (typeof bad !== 'string' || typeof good !== 'string' || !bad || !good) throw new UsageError('Choose a bad commit and a good commit.');
    const badSha = await this.#commit(bad);
    const goodSha = await this.#commit(good);
    if (!badSha || !goodSha) throw new UsageError('Choose commits that exist in this repository.');
    if (badSha === goodSha) throw new UsageError('The good and bad commits must be different.');
    const ancestor = await this.#repo.git.run(['merge-base', '--is-ancestor', goodSha, badSha]);
    if (ancestor.code !== 0) throw new WorkflowError('The good commit must be an older commit on the history of the bad one.', { hint: 'Pick a good commit from before the problem appeared, on the same line of history.' });
    const dirty = await this.#repo.git.output(['status', '--porcelain', '--untracked-files=no']);
    if (dirty.trim()) throw new WorkflowError('Commit or stash your changes before starting a bisect.', { hint: 'Bisect checks out other commits, which could mix them with your changes.' });
    const result = await this.#repo.git.run(['bisect', 'start', badSha, goodSha, '--']);
    if (result.code !== 0) throw new WorkflowError(`Could not start the bisect: ${(result.stderr || result.stdout).trim()}`);
    return this.status();
  }

  async mark({ verdict, commit }) {
    if (!VERDICTS.has(verdict)) throw new UsageError('Mark the commit as good, bad or skip.');
    if (!this.active()) throw new WorkflowError('No bisect is running.');
    const head = await this.#repo.headCommit();
    if (typeof commit !== 'string' || !SHA.test(commit) || head !== commit) {
      throw new WorkflowError('The checked-out commit changed since it was shown, so nothing was marked.', { hint: 'Look at the commit that is checked out now and mark it again.' });
    }
    const dirty = await this.#repo.git.output(['status', '--porcelain', '--untracked-files=no']);
    if (dirty.trim()) throw new WorkflowError('Undo or stash your edits before marking this commit.', { hint: 'Bisect checks out the next commit, which could mix it with your edits.' });
    const result = await this.#repo.git.run(['bisect', verdict]);
    if (result.code !== 0 && !/first bad commit|only 'skip'ped commits/.test(result.stdout)) {
      throw new WorkflowError(`Could not mark the commit: ${(result.stderr || result.stdout).trim()}`);
    }
    return this.status();
  }

  async reset() {
    if (!this.active()) throw new WorkflowError('No bisect is running.');
    const result = await this.#repo.git.run(['bisect', 'reset']);
    if (result.code !== 0) throw new WorkflowError(`Could not end the bisect: ${(result.stderr || result.stdout).trim()}`, { hint: 'Commit, stash or undo your edits, then try again.' });
    return { active: false };
  }
}
