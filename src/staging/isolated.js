import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { IndexEntries } from '../git/index-entries.js';
import { parseNameStatus } from '../git/status.js';
import { WorkflowError } from '../utils/errors.js';
import { StagingDirectory, writeAtomic } from './directory.js';
import { StagingLock } from './lock.js';

export class StagingConflictError extends WorkflowError {
  constructor(area, conflicts) {
    super(
      `The "${area}" staging area is out of date: HEAD changed ${conflicts.length} path(s) that are also staged there:\n${conflicts
        .slice(0, 10)
        .map((conflict) => `    ${conflict.path}`)
        .join('\n')}`,
      {
        hint: `Nothing was changed. Review the file(s), then re-stage them ("git-workflow stage <path>") or drop them from the area ("git-workflow unstage --area ${area} <path>").`,
      },
    );
    this.name = 'StagingConflictError';
    this.area = area;
    this.conflicts = conflicts;
  }
}

const latin1ToText = (file) => Buffer.from(file, 'latin1').toString('utf8');
const nulInput = (paths) => Buffer.from(paths.map((entry) => `${entry}\0`).join(''), 'utf8');
const toIndexEntries = (map) => new Map([...map].map(([file, entry]) => [file, entry ? `${entry} 0` : null]));

const changesKey = (changes) =>
  changes
    .map((change) => `${change.path}\0${change.after ?? '-'}`)
    .sort()
    .join('\n');

class StagingArea {
  #repo;

  constructor(repo, directory, name) {
    this.#repo = repo;
    this.name = name;
    const files = directory.filesOf(name);
    this.indexFile = files.index;
    this.metaFile = files.meta;
  }

  get exists() {
    return existsSync(this.indexFile);
  }

  git(file = this.indexFile) {
    return this.#repo.git.withEnv({ GIT_INDEX_FILE: file });
  }

  meta() {
    try {
      const meta = JSON.parse(readFileSync(this.metaFile, 'utf8'));
      return meta && typeof meta.base === 'string' ? meta : null;
    } catch {
      return null;
    }
  }

  writeBase(tree) {
    writeAtomic(this.metaFile, JSON.stringify({ area: this.name, base: tree }));
  }

  remove() {
    rmSync(this.indexFile, { force: true });
    rmSync(this.metaFile, { force: true });
  }

  async rebuild(tree, entries = new Map()) {
    const temp = `${this.indexFile}.${process.pid}.new`;
    rmSync(temp, { force: true });
    const git = this.git(temp);
    try {
      await git.check(['read-tree', tree]);
      if (entries.size) await new IndexEntries(git).write(toIndexEntries(entries));
      renameSync(temp, this.indexFile);
    } finally {
      rmSync(temp, { force: true });
    }
    this.writeBase(tree);
  }

  async changes(tree) {
    const out = await this.git().output(
      ['diff-index', '--cached', '--raw', '-z', '--no-renames', '--full-index', '--ignore-submodules=none', tree],
      { encoding: 'buffer' },
    );
    const fields = out.toString('latin1').split('\0');
    const changes = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const header = fields[i];
      if (!header.startsWith(':')) break;
      const [oldMode, newMode, oldOid, newOid, status] = header.slice(1).split(' ');
      changes.push({
        path: fields[i + 1],
        status,
        before: status === 'A' ? null : `${oldMode} ${oldOid}`,
        after: status === 'D' ? null : `${newMode} ${newOid}`,
      });
    }
    return changes;
  }
}

export class StagingStore {
  #repo;
  #directory;

  constructor(repo) {
    this.#repo = repo;
    this.#directory = StagingDirectory.of(repo);
  }

  get directory() {
    return this.#directory;
  }

  storedAreas() {
    return this.#directory.areas();
  }

  indexFile(name) {
    return this.#area(name).indexFile;
  }

  async withLock(fn) {
    this.#directory.ensure(this.#repo.root);
    return new StagingLock(this.#directory.lockFile).hold(fn);
  }

  async head() {
    const commit = await this.#repo.headCommit();
    const tree = commit
      ? await this.#repo.git.output(['rev-parse', `${commit}^{tree}`])
      : await this.#repo.git.output(['hash-object', '-t', 'tree', '--stdin'], { input: '' });
    return { commit, tree };
  }

  async sync(name, head) {
    const area = this.#area(name);
    if (!area.exists) return { conflicts: [] };
    const meta = area.meta();
    if (!meta) {
      throw new WorkflowError(`The "${name}" staging area has no readable metadata (${area.metaFile}).`, {
        hint: `Its index is kept. Inspect it with: GIT_INDEX_FILE='${area.indexFile}' git status`,
      });
    }
    if (meta.base === head.tree) return { conflicts: [] };

    const changes = await area.changes(meta.base);
    const current = changes.length ? await this.#listTree(head.tree) : new Map();
    const carry = new Map();
    const conflicts = [];
    for (const change of changes) {
      const now = current.get(change.path) ?? null;
      if (now === change.before) carry.set(change.path, change.after);
      else if (now === change.after) continue;
      else conflicts.push({ path: latin1ToText(change.path), staged: change.after, head: now });
    }
    if (conflicts.length) return { conflicts };
    await area.rebuild(head.tree, carry);
    return { conflicts: [] };
  }

  async stagedFiles(name, head) {
    const area = this.#area(name);
    if (!area.exists) return [];
    const out = await area
      .git()
      .output(['diff-index', '--cached', '--name-status', '-z', '-M', '--ignore-submodules=none', head.tree], {
        encoding: 'buffer',
      });
    return parseNameStatus(out);
  }

  async numstat(name, head) {
    const area = this.#area(name);
    const stats = new Map();
    if (!area.exists) return stats;
    const out = await area.git().output(['diff-index', '--cached', '--numstat', '-z', '-M', head.tree]);
    const fields = out.split('\0');
    for (let i = 0; i < fields.length; i += 1) {
      const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(fields[i]);
      if (!match) continue;
      let file = match[3];
      if (file === '') {
        file = fields[i + 2];
        i += 2;
      }
      stats.set(file, { binary: match[1] === '-', added: Number(match[1]) || 0, deleted: Number(match[2]) || 0 });
    }
    return stats;
  }

  async diff(name, head, { stat = false } = {}) {
    const area = this.#area(name);
    if (!area.exists) return '';
    return area.git().output(['diff-index', '--cached', '-M', ...(stat ? ['--stat'] : ['-p']), head.tree], { trim: false });
  }

  async list(config) {
    return this.withLock(async () => {
      const head = await this.head();
      const names = [...new Set([...config.areas.map((area) => area.name), ...this.storedAreas()])];
      const areas = [];
      for (const name of names) {
        const configured = config.areas.find((area) => area.name === name) ?? null;
        const entry = { name, area: configured, files: [], conflicts: [], error: null, indexFile: this.indexFile(name) };
        try {
          entry.conflicts = (await this.sync(name, head)).conflicts;
          if (!entry.conflicts.length) entry.files = await this.stagedFiles(name, head);
        } catch (error) {
          entry.error = error.message;
        }
        areas.push(entry);
      }
      return { head, areas };
    });
  }

  async stage(name, paths, { patch = false } = {}) {
    return this.withLock(async () => {
      const head = await this.head();
      const area = this.#area(name);
      if (!area.exists) await this.#create(area, head);
      await this.#syncOrThrow(name, head);
      if (patch) {
        const result = await area.git().interactive(['--literal-pathspecs', 'add', '--patch', '--', ...paths]);
        if (result.code !== 0) {
          throw new WorkflowError(`"git add --patch" exited with code ${result.code}.`, {
            hint: 'Hunks you already accepted stay staged in this area.',
            exitCode: result.code,
          });
        }
      } else {
        await area
          .git()
          .check(['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: nulInput(paths) });
      }
      await this.#dropIfEmpty(area, head);
    });
  }

  async unstage(name, paths) {
    return this.withLock(async () => {
      const area = this.#area(name);
      if (!area.exists) return 0;
      if (paths === null) {
        area.remove();
        return 1;
      }
      const meta = area.meta();
      if (!meta) throw new WorkflowError(`The "${name}" staging area has no readable metadata.`);
      await area
        .git()
        .check(['--literal-pathspecs', 'reset', '-q', meta.base, '--pathspec-from-file=-', '--pathspec-file-nul'], {
          input: nulInput(paths),
        });
      await this.#dropIfEmpty(area, await this.head());
      return paths.length;
    });
  }

  async fingerprint(name, head) {
    const area = this.#area(name);
    if (!area.exists) return '';
    return changesKey(await area.changes(head.tree));
  }

  async commit(name, paragraphs, { expected } = {}) {
    return this.withLock(async () => {
      const operation = this.#repo.operationInProgress();
      if (operation) {
        throw new WorkflowError(`A ${operation} is in progress; component commits are refused until it is finished.`, {
          hint: `Finish or abort it with native Git ("command git ${operation === 'am' ? 'am' : operation} --continue" / "--abort"). The staging areas are kept.`,
        });
      }
      const head = await this.head();
      const area = this.#area(name);
      if (!area.exists) throw new WorkflowError(`Nothing is staged in the "${name}" staging area.`);
      await this.#syncOrThrow(name, head);
      const missing = await this.#missingObjects(area, head);
      if (missing.length) {
        throw new WorkflowError(
          `The "${name}" staging area refers to ${missing.length} object(s) that no longer exist (pruned by "git gc"?).`,
          { hint: `Re-stage the affected files with "git-workflow stage". Missing: ${missing.slice(0, 3).join(', ')}` },
        );
      }
      const changes = await area.changes(head.tree);
      if (changes.length === 0) {
        await this.#dropIfEmpty(area, head);
        throw new WorkflowError(`Nothing is staged in the "${name}" staging area.`);
      }
      if (expected !== undefined && changesKey(changes) !== expected) {
        throw new WorkflowError(
          `The "${name}" staging area changed while the commit was being prepared (something was staged or unstaged there meanwhile). Nothing was committed.`,
          { hint: `Review it with "git-workflow staged ${name}" and run "git commit" again.` },
        );
      }

      const staged = new Set(changes.map((change) => change.path));
      const directory = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-area-'));
      const temp = path.join(directory, 'index');
      try {
        copyFileSync(area.indexFile, temp);
        const args = ['commit', ...paragraphs.flatMap((paragraph) => ['-m', paragraph])];
        const result = await area.git(temp).interactive(args);
        if (result.code !== 0) return { code: result.code, stderr: result.stderr };

        const after = await this.head();
        const parent =
          (await this.#repo.git.run(['rev-parse', '--verify', '--quiet', `${after.commit}^`])).stdout.trim() || null;
        const raced = parent !== head.commit;

        area.remove();

        const committed = raced ? [] : await this.#changedBetween(head.tree, after.tree);
        const extra = committed.filter((file) => !staged.has(file)).map(latin1ToText);

        const { kept: sharedKept, unaligned, reason: unalignedReason } = await this.#alignSharedIndex(head.tree, after.tree);
        return { code: 0, stderr: result.stderr, commit: after.commit, sharedKept, unaligned, unalignedReason, raced, extra };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  #area(name) {
    return new StagingArea(this.#repo, this.#directory, name);
  }

  async #create(area, head) {
    this.#directory.ensure(this.#repo.root);
    await area.rebuild(head.tree);
  }

  async #syncOrThrow(name, head) {
    const { conflicts } = await this.sync(name, head);
    if (conflicts.length) throw new StagingConflictError(name, conflicts);
  }

  async #dropIfEmpty(area, head) {
    if (!area.exists) return;
    if (area.meta()?.base !== head.tree) return;
    if ((await area.changes(head.tree)).length === 0) area.remove();
  }

  async #listTree(tree) {
    const out = await this.#repo.git.output(['ls-tree', '-r', '-z', '--full-tree', tree], { encoding: 'buffer' });
    const entries = new Map();
    for (const record of out.toString('latin1').split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      const [mode, , oid] = record.slice(0, tab).split(' ');
      entries.set(record.slice(tab + 1), `${mode} ${oid}`);
    }
    return entries;
  }

  async #missingObjects(area, head) {
    const changes = await area.changes(head.tree);
    const oids = changes
      .filter((change) => change.after && !change.after.startsWith('160000 '))
      .map((change) => change.after.split(' ')[1])
      .filter((oid) => !/^0+$/.test(oid));
    if (oids.length === 0) return [];
    const result = await this.#repo.git.run(['cat-file', '--batch-check'], { input: `${oids.join('\n')}\n` });
    return result.stdout.split('\n').filter((line) => line.endsWith(' missing'));
  }

  async #changedBetween(oldTree, newTree) {
    const out = await this.#repo.git.output(['diff-tree', '-r', '-z', '--name-only', '--no-renames', oldTree, newTree], {
      encoding: 'buffer',
    });
    return out.toString('latin1').split('\0').filter(Boolean);
  }

  async #alignSharedIndex(oldTree, newTree) {
    const out = await this.#repo.git.output(
      ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--full-index', oldTree, newTree],
      { encoding: 'buffer' },
    );
    const fields = out.toString('latin1').split('\0');
    const shared = new IndexEntries(this.#repo.git);
    for (let attempt = 1; ; attempt += 1) {
      const current = await shared.list();
      const updates = new Map();
      const kept = [];
      for (let i = 0; i + 1 < fields.length; i += 2) {
        if (!fields[i].startsWith(':')) break;
        const [oldMode, newMode, oldOid, newOid, status] = fields[i].slice(1).split(' ');
        const file = fields[i + 1];
        const before = status === 'A' ? null : `${oldMode} ${oldOid} 0`;
        const now = current.get(file) ?? null;
        if (now === before) updates.set(file, status === 'D' ? null : `${newMode} ${newOid} 0`);
        else kept.push(latin1ToText(file));
      }
      if (updates.size === 0) return { kept, unaligned: [], reason: null };
      try {
        await shared.write(updates);
        return { kept, unaligned: [], reason: null };
      } catch (error) {
        const detail = String(error.stderr ?? error.message ?? '').trim();
        const locked = /index\.lock/.test(detail);
        if (locked && attempt < 15) {
          await sleep(200);
          continue;
        }
        return { kept, unaligned: [...updates.keys()].map(latin1ToText), reason: locked ? 'locked' : detail || 'unknown error' };
      }
    }
  }
}
