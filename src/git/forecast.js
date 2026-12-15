import { UsageError } from '../utils/errors.js';

const FIELD = '\x1f';
const MIN_FORECAST_GIT = [2, 38];
const RECENT_DAYS = 30;
const CANDIDATES = 15;

export class ConflictForecast {
  #repo;
  #supported = null;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async supported() {
    if (this.#supported !== null) return this.#supported;
    const output = await this.#git.output(['version']);
    const [major, minor] = (/(\d+)\.(\d+)/.exec(output) ?? []).slice(1).map(Number);
    this.#supported = major > MIN_FORECAST_GIT[0] || (major === MIN_FORECAST_GIT[0] && minor >= MIN_FORECAST_GIT[1]);
    return this.#supported;
  }

  async check(target) {
    if (typeof target !== 'string' || !target || target.startsWith('-')) throw new UsageError('Choose a branch to check against.');
    if (!(await this.supported())) return { target, available: false };
    const head = await this.#repo.headCommit();
    if (!head) return { target, available: true, clean: true, files: [], behind: 0, ahead: 0, upToDate: true };
    const resolved = await this.#git.run(['rev-parse', '--verify', '--quiet', `${target}^{commit}`]);
    if (resolved.code !== 0) throw new UsageError(`There is no branch "${target}".`);
    const [behind, ahead] = await this.#leftRight(target);
    if (behind === 0) return { target, available: true, clean: true, files: [], behind, ahead, upToDate: true };
    const result = await this.#git.run(['merge-tree', '--write-tree', '--no-messages', '--name-only', 'HEAD', target]);
    if (result.code === 0) return { target, available: true, clean: true, files: [], behind, ahead, upToDate: false };
    if (result.code !== 1) return { target, available: true, clean: null, files: [], behind, ahead, upToDate: false, error: (result.stderr.trim() || `exit code ${result.code}`).split('\n')[0] };
    const paths = [...new Set(result.stdout.split('\n').slice(1).map((line) => line.trim()).filter(Boolean))];
    const base = await this.#mergeBase(target);
    const files = [];
    for (const file of paths) files.push({ path: file, changedBy: await this.#lastChange(base, target, file) });
    return { target, available: true, clean: false, files, behind, ahead, upToDate: false };
  }

  async scan({ limit = 6 } = {}) {
    const branch = await this.#repo.currentBranch();
    if (!(await this.supported())) return { available: false, branch, results: [] };
    const head = await this.#repo.headCommit();
    if (!head) return { available: true, branch, head: null, results: [] };
    const remoteBranches = await this.#remoteBranches();
    const upstream = branch ? await this.#repo.remotes.upstream() : null;
    const main = this.#defaultBranch(remoteBranches, branch);
    const results = [];
    for (const [role, target] of [['main', main], ['upstream', upstream !== main ? upstream : null]]) {
      if (target && target !== branch) results.push({ ...(await this.check(target)), role });
    }
    const skip = new Set([main, upstream].filter(Boolean));
    const since = Date.now() / 1000 - RECENT_DAYS * 86400;
    const others = remoteBranches.filter((entry) => !skip.has(entry.name) && entry.date >= since && entry.name.split('/').slice(1).join('/') !== branch).slice(0, CANDIDATES);
    const teammates = [];
    for (const entry of others) {
      if (teammates.length >= limit) break;
      if (!(await this.#touchesSameFiles(entry.name))) continue;
      const result = await this.check(entry.name);
      if (result.clean === false) teammates.push({ ...result, role: 'teammate', author: entry.author, date: entry.date });
    }
    return { available: true, branch, head, results: [...results, ...teammates] };
  }

  async quick() {
    if (!(await this.supported()) || !(await this.#repo.headCommit())) return null;
    const branch = await this.#repo.currentBranch();
    const main = this.#defaultBranch(await this.#remoteBranches(), branch);
    if (!main) return null;
    const result = await this.check(main);
    return result.clean === false ? { target: main, files: result.files.length } : null;
  }

  #defaultBranch(remoteBranches, branch) {
    const names = remoteBranches.map((entry) => entry.name);
    const preferred = remoteBranches.find((entry) => entry.isDefault)?.name;
    const candidates = [preferred, 'origin/main', 'origin/master', 'origin/develop', ...names.filter((name) => /\/(main|master)$/.test(name))];
    return candidates.find((name) => name && names.includes(name) && name.split('/').slice(1).join('/') !== branch) ?? null;
  }

  async #remoteBranches() {
    const out = await this.#git.output(['for-each-ref', '--sort=-committerdate', `--format=%(refname)${FIELD}%(refname:short)${FIELD}%(committerdate:unix)${FIELD}%(authorname)${FIELD}%(symref:short)`, 'refs/remotes'], { trim: false });
    const rows = out.split('\n').filter(Boolean).map((line) => {
      const [ref, name, date, author, symref] = line.split(FIELD);
      return { ref, name, date: Number(date) || 0, author, symref };
    });
    const defaults = new Set(rows.filter((row) => row.ref.endsWith('/HEAD') && row.symref).map((row) => row.symref));
    return rows.filter((row) => !row.ref.endsWith('/HEAD')).map(({ name, date, author }) => ({ name, date, author, isDefault: defaults.has(name) }));
  }

  async #touchesSameFiles(target) {
    const base = await this.#mergeBase(target);
    if (!base) return false;
    const theirs = await this.#changed(base, target);
    if (!theirs.size) return false;
    const ours = await this.#changed(base, 'HEAD');
    for (const file of ours) if (theirs.has(file)) return true;
    return false;
  }

  async #changed(from, to) {
    const out = await this.#git.output(['diff', '--name-only', '--no-renames', '-z', from, to, '--'], { trim: false });
    return new Set(out.split('\0').filter(Boolean));
  }

  async #mergeBase(target) {
    const result = await this.#git.run(['merge-base', 'HEAD', target]);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  async #leftRight(target) {
    const out = await this.#git.output(['rev-list', '--left-right', '--count', `${target}...HEAD`]);
    const [behind, ahead] = out.trim().split(/\s+/).map(Number);
    return [behind || 0, ahead || 0];
  }

  async #lastChange(base, target, file) {
    const range = base ? `${base}..${target}` : target;
    const out = await this.#git.output(['log', '-1', `--format=%an${FIELD}%ct${FIELD}%h${FIELD}%s`, range, '--', file]);
    if (!out.trim()) return null;
    const [author, date, short, subject] = out.trim().split(FIELD);
    return { author, date: Number(date) || 0, short, subject };
  }
}
