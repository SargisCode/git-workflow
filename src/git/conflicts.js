import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitError, UsageError, WorkflowError } from '../utils/errors.js';

const MARKER_SIZE = 31;
const OURS = '<'.repeat(MARKER_SIZE);
const BASE = '|'.repeat(MARKER_SIZE);
const SPLIT = '='.repeat(MARKER_SIZE);
const THEIRS = '>'.repeat(MARKER_SIZE);
const TEXT_LIMIT = 2 * 1024 * 1024;
const QUIET_EDITOR = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' };

const KINDS = {
  UU: 'both-modified',
  AA: 'both-added',
  DU: 'deleted-by-us',
  UD: 'deleted-by-them',
  AU: 'added-by-us',
  UA: 'added-by-them',
  DD: 'both-deleted',
};

const CONTINUE = {
  merge: ['commit', '--no-edit'],
  rebase: ['rebase', '--continue'],
  'cherry-pick': ['cherry-pick', '--continue'],
  revert: ['revert', '--continue'],
};

const ABORT = {
  merge: ['merge', '--abort'],
  rebase: ['rebase', '--abort'],
  'cherry-pick': ['cherry-pick', '--abort'],
  revert: ['revert', '--abort'],
};

export function splitLines(text) {
  if (!text) return [];
  const lines = text.split('\n').map((line, index, all) => (index < all.length - 1 ? `${line}\n` : line));
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function parseMerged(text) {
  const chunks = [];
  let common = [];
  let conflict = null;
  let section = null;
  const flush = () => {
    if (common.length) chunks.push({ type: 'common', lines: common });
    common = [];
  };
  for (const line of splitLines(text)) {
    const bare = line.replace(/\r?\n$/, '');
    if (!conflict && bare.startsWith(`${OURS} `)) {
      flush();
      conflict = { type: 'conflict', current: [], base: [], incoming: [] };
      section = 'current';
    } else if (conflict && section === 'current' && bare.startsWith(`${BASE} `)) {
      section = 'base';
    } else if (conflict && (section === 'current' || section === 'base') && bare === SPLIT) {
      section = 'incoming';
    } else if (conflict && section === 'incoming' && bare.startsWith(`${THEIRS} `)) {
      chunks.push(conflict);
      conflict = null;
      section = null;
    } else if (conflict) {
      conflict[section].push(line);
    } else {
      common.push(line);
    }
  }
  if (conflict) throw new WorkflowError('The merged file could not be read: a conflict block is not closed.');
  flush();
  return chunks;
}

function isBinary(buffer) {
  return buffer.length > TEXT_LIMIT || buffer.subarray(0, 8000).includes(0);
}

function requirePath(file) {
  if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file) || file.split(/[/\\]/).includes('..')) {
    throw new UsageError('Pass the path of a conflicted file, relative to the repository root.');
  }
  return file;
}

export class ConflictResolver {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async summary() {
    const operation = this.#repo.operationInProgress();
    const files = await this.#unmerged();
    return { operation, files, sides: operation || files.length ? await this.#sides(operation) : null, canContinue: Boolean(CONTINUE[operation]) && files.length === 0, canAbort: Boolean(ABORT[operation]) };
  }

  async file(file) {
    const checked = requirePath(file);
    const entry = (await this.#unmerged()).find((item) => item.path === checked);
    if (!entry) throw new UsageError(`${checked} has no unresolved conflict.`);
    const operation = this.#repo.operationInProgress();
    const sides = await this.#sides(operation);
    const stages = await this.#stages(checked);
    const blobs = {};
    for (const [stage, info] of Object.entries(stages)) blobs[stage] = await this.#git.output(['cat-file', 'blob', info.sha], { encoding: 'buffer' });
    const current = blobs[sides.currentStage] ?? null;
    const incoming = blobs[sides.incomingStage] ?? null;
    const base = blobs[1] ?? null;
    const describe = (buffer, stage) => (buffer ? { exists: true, binary: isBinary(buffer), size: buffer.length, mode: stages[stage].mode } : { exists: false });
    const result = {
      path: checked,
      kind: entry.kind,
      operation,
      sides,
      current: describe(current, sides.currentStage),
      incoming: describe(incoming, sides.incomingStage),
      base: describe(base, 1),
      chunks: null,
      conflicts: 0,
      textual: false,
    };
    if (!current || !incoming || isBinary(current) || isBinary(incoming) || (base && isBinary(base))) return result;
    const merged = await this.#mergeFile(current, base ?? Buffer.alloc(0), incoming);
    result.chunks = parseMerged(merged.toString('utf8'));
    result.conflicts = result.chunks.filter((chunk) => chunk.type === 'conflict').length;
    result.textual = true;
    return result;
  }

  async resolve({ path: file, content, take }) {
    const checked = requirePath(file);
    const entry = (await this.#unmerged()).find((item) => item.path === checked);
    if (!entry) throw new UsageError(`${checked} has no unresolved conflict.`);
    const target = path.join(this.#repo.root, checked);
    if (!path.resolve(target).startsWith(`${path.resolve(this.#repo.root)}${path.sep}`)) throw new UsageError('That path is outside the repository.');
    if (take === 'delete') {
      await this.#git.check(['rm', '--quiet', '--force', '--', checked]);
      return { path: checked, resolution: 'deleted' };
    }
    let bytes;
    if (take === 'current' || take === 'incoming') {
      const sides = await this.#sides(this.#repo.operationInProgress());
      const stage = take === 'current' ? sides.currentStage : sides.incomingStage;
      const info = (await this.#stages(checked))[stage];
      if (!info) {
        await this.#git.check(['rm', '--quiet', '--force', '--', checked]);
        return { path: checked, resolution: 'deleted' };
      }
      bytes = await this.#git.output(['cat-file', 'blob', info.sha], { encoding: 'buffer' });
    } else if (typeof content === 'string') {
      bytes = Buffer.from(content, 'utf8');
    } else {
      throw new UsageError('Choose a version, or pass the resolved content.');
    }
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    await this.#git.check(['add', '--', checked]);
    return { path: checked, resolution: take ?? 'edited' };
  }

  async continue() {
    const operation = this.#repo.operationInProgress();
    if (!CONTINUE[operation]) throw new UsageError('There is no merge or rebase to continue.');
    const left = await this.#unmerged();
    if (left.length) throw new UsageError(`Resolve ${left.length === 1 ? '1 more file' : `${left.length} more files`} first.`);
    const result = await this.#git.withEnv(QUIET_EDITOR).run(CONTINUE[operation]);
    const after = await this.summary();
    if (result.code !== 0 && !after.files.length && after.operation === operation) {
      const detail = `${result.stdout}\n${result.stderr}`.trim().split('\n').filter(Boolean).slice(-3).join('\n');
      throw new GitError(`Could not continue the ${operation}: ${detail || `exit code ${result.code}`}`, {
        code: result.code,
        stderr: result.stderr,
        hint: /nothing to commit|empty/i.test(detail) ? 'The resolution left no changes. Skip this commit with native Git (git rebase --skip), or abort.' : undefined,
      });
    }
    return { ...after, finished: !after.operation, stoppedAgain: after.files.length > 0 };
  }

  async abort() {
    const operation = this.#repo.operationInProgress();
    if (!ABORT[operation]) throw new UsageError('There is no merge or rebase to abort.');
    await this.#git.withEnv(QUIET_EDITOR).check(ABORT[operation]);
    return this.summary();
  }

  async #unmerged() {
    const entries = await this.#repo.index.status();
    return entries
      .filter((entry) => entry.kind === 'unmerged')
      .map((entry) => ({ path: entry.path.text, kind: KINDS[`${entry.x}${entry.y}`] ?? 'both-modified' }));
  }

  async #stages(file) {
    const output = await this.#git.output(['ls-files', '-u', '-z', '--', `:(top,literal)${file}`], { trim: false });
    const stages = {};
    for (const record of output.split('\0').filter(Boolean)) {
      const match = /^(\d+) ([0-9a-f]+) ([123])\t/.exec(record);
      if (match) stages[match[3]] = { mode: match[1], sha: match[2] };
    }
    return stages;
  }

  async #mergeFile(current, base, incoming) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-merge-'));
    try {
      const files = { current: path.join(dir, 'current'), base: path.join(dir, 'base'), incoming: path.join(dir, 'incoming') };
      writeFileSync(files.current, current, { mode: 0o600 });
      writeFileSync(files.base, base, { mode: 0o600 });
      writeFileSync(files.incoming, incoming, { mode: 0o600 });
      const result = await this.#git.run(['merge-file', '-p', '--diff3', `--marker-size=${MARKER_SIZE}`, '-L', 'current', '-L', 'base', '-L', 'incoming', files.current, files.base, files.incoming], { encoding: 'buffer' });
      if (result.code < 0 || result.code > 127) throw new GitError(`git merge-file failed: ${result.stderr.trim()}`, { code: result.code });
      return result.stdout;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async #sides(operation) {
    const branch = await this.#repo.currentBranch();
    if (operation === 'rebase') {
      const onto = this.#read('rebase-merge/onto') ?? this.#read('rebase-apply/onto');
      const head = this.#read('rebase-merge/head-name') ?? this.#read('rebase-apply/head-name');
      const stopped = this.#read('rebase-merge/stopped-sha') ?? this.#read('rebase-apply/original-commit');
      const subject = stopped ? await this.#subject(stopped) : null;
      const upstream = onto ? await this.#nameOf(onto) : null;
      return {
        currentStage: 3,
        incomingStage: 2,
        currentLabel: 'Your changes',
        currentDetail: [head?.replace(/^refs\/heads\//, ''), subject ? `commit “${subject}”` : null].filter(Boolean).join(' · ') || 'the commit being replayed',
        incomingLabel: 'Incoming changes',
        incomingDetail: upstream ?? 'the branch you are rebasing onto',
      };
    }
    const incomingRef = operation === 'merge' ? this.#read('MERGE_HEAD') : operation === 'cherry-pick' ? this.#read('CHERRY_PICK_HEAD') : operation === 'revert' ? this.#read('REVERT_HEAD') : null;
    const message = operation === 'merge' ? this.#read('MERGE_MSG')?.split('\n')[0] : null;
    const fromMessage = message ? /Merge (?:remote-tracking )?branch '([^']+)'(?: of (\S+))?/.exec(message) : null;
    return {
      currentStage: 2,
      incomingStage: 3,
      currentLabel: 'Your changes',
      currentDetail: branch ? `${branch} (HEAD)` : 'HEAD',
      incomingLabel: 'Incoming changes',
      incomingDetail: fromMessage ? `${fromMessage[1]}${fromMessage[2] ? ` from ${fromMessage[2]}` : ''}` : incomingRef ? (await this.#nameOf(incomingRef.split('\n')[0])) ?? 'incoming commit' : 'incoming',
    };
  }

  #read(name) {
    const file = path.join(this.#repo.gitDir, name);
    if (!existsSync(file)) return null;
    try {
      return readFileSync(file, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  async #subject(sha) {
    const result = await this.#git.run(['log', '-1', '--format=%s', sha, '--']);
    return result.code === 0 ? result.stdout.trim() || null : null;
  }

  async #nameOf(sha) {
    const result = await this.#git.run(['name-rev', '--name-only', '--no-undefined', '--exclude=refs/tags/*', sha]);
    const name = result.code === 0 ? result.stdout.trim().replace(/^remotes\//, '') : '';
    const short = (await this.#git.run(['rev-parse', '--short', sha])).stdout.trim();
    return name ? `${name.replace(/[~^]\d*$/, '')} (${short})` : short || null;
  }
}
