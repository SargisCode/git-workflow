import { createHash } from 'node:crypto';
import { UsageError, WorkflowError } from '../utils/errors.js';

const DIFF_ARGS = ['-c', 'core.quotePath=true', '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '-M'];
const WHOLE_ONLY = [
  [/^new file mode /, 'This file is new. Stage or unstage it as a whole.'],
  [/^deleted file mode /, 'This file was deleted. Stage or unstage the deletion as a whole.'],
  [/^(rename|copy) from /, 'This file was moved. Stage or unstage it as a whole.'],
  [/^(Binary files |GIT binary patch)/, 'Parts of binary files cannot be staged.'],
];

export function fingerprintOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function inspectPatch(text) {
  const lines = text.replace(/\n$/, '').split('\n');
  if (!text.trim()) return { allowed: false, reason: 'There are no changes to pick from.' };
  if (lines[0].startsWith('diff --cc ') || lines[0].startsWith('diff --combined ')) return { allowed: false, reason: 'Resolve the conflict in this file first.' };
  if (lines.filter((line) => line.startsWith('diff --git ')).length !== 1) return { allowed: false, reason: 'Pick lines from one file at a time.' };
  const start = lines.findIndex((line) => line.startsWith('@@ '));
  const head = start < 0 ? lines : lines.slice(0, start);
  for (const [pattern, reason] of WHOLE_ONLY) {
    if (head.some((line) => pattern.test(line))) return { allowed: false, reason };
  }
  if (start < 0) return { allowed: false, reason: 'Only the file mode changed. Stage or unstage it as a whole.' };
  return { allowed: true, reason: null };
}

function parse(text) {
  const lines = text.replace(/\n$/, '').split('\n');
  const head = [];
  const hunks = [];
  for (const line of lines) {
    if (line.startsWith('@@ ')) hunks.push({ header: line, lines: [] });
    else if (hunks.length) hunks.at(-1).lines.push(line);
    else if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ')) head.push(line);
  }
  return { head, hunks };
}

function normalize(selection, hunks) {
  if (!Array.isArray(selection) || selection.length === 0) throw new UsageError('Choose the changes to use.');
  const chosen = new Map();
  for (const entry of selection) {
    const index = entry?.hunk;
    if (!Number.isInteger(index) || index < 0 || index >= hunks.length) throw new WorkflowError('The selection no longer matches the file.', { hint: 'Reload the diff and choose again.' });
    const lines = entry.lines === null || entry.lines === undefined ? null : entry.lines;
    if (lines !== null && (!Array.isArray(lines) || lines.some((line) => !Number.isInteger(line) || !/^[+-]/.test(hunks[index].lines[line] ?? '')))) {
      throw new WorkflowError('The selection no longer matches the file.', { hint: 'Reload the diff and choose again.' });
    }
    const previous = chosen.get(index);
    if (previous === null || lines === null) chosen.set(index, null);
    else chosen.set(index, new Set([...(previous ?? []), ...lines]));
  }
  return [...chosen.entries()].sort((a, b) => a[0] - b[0]);
}

function endsCleanly(body) {
  const open = { old: false, new: false };
  let previous = null;
  for (const line of body) {
    const sign = line[0];
    if (sign === '\\') {
      if (previous !== '+') open.old = true;
      if (previous !== '-') open.new = true;
      continue;
    }
    if (sign !== '+' && open.old) return false;
    if (sign !== '-' && open.new) return false;
    previous = sign;
  }
  return true;
}

export function buildPatch(text, selection, { reverse }) {
  const { head, hunks } = parse(text);
  const out = [...head];
  let count = 0;
  for (const [index, picked] of normalize(selection, hunks)) {
    const hunk = hunks[index];
    const body = [];
    let changes = 0;
    let kept = true;
    hunk.lines.forEach((line, position) => {
      const sign = line[0];
      if (sign === '\\') {
        if (kept) body.push(line);
        return;
      }
      if (sign !== '+' && sign !== '-') {
        body.push(line);
        kept = true;
        return;
      }
      if (picked === null || picked.has(position)) {
        body.push(line);
        changes += 1;
        kept = true;
      } else if ((sign === '+') !== reverse) {
        kept = false;
      } else {
        body.push(` ${line.slice(1)}`);
        kept = true;
      }
    });
    if (!changes) continue;
    if (!endsCleanly(body)) {
      throw new WorkflowError('The last line of this file has no line break, so it cannot be split from the lines around it. Nothing was changed.', { hint: 'Choose the whole hunk, or include the changes next to the last line.' });
    }
    count += changes;
    out.push(hunk.header.replace(/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@).*$/, '$1'), ...body);
  }
  if (!count) throw new UsageError('Choose at least one changed line.');
  return { patch: `${out.join('\n')}\n`, lines: count };
}

export class PartialStagingService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  async read({ path: file, kind, ignoreWhitespace = false }) {
    const args = [...DIFF_ARGS, ...(kind === 'staged' ? ['--cached'] : []), ...(ignoreWhitespace ? ['-w'] : []), '--', file];
    const buffer = await this.#repo.git.output(args, { encoding: 'buffer' });
    return { buffer, text: buffer.toString('utf8') };
  }

  async apply({ path: file, kind, action, selection, fingerprint }) {
    const plan = { stage: ['worktree', ['--cached']], unstage: ['staged', ['--cached', '--reverse']], discard: ['worktree', ['--reverse']] }[action];
    if (!plan) throw new UsageError('Choose to stage, unstage or discard.');
    if (kind !== plan[0]) throw new UsageError(action === 'unstage' ? 'Only staged changes can be unstaged.' : 'Only unstaged changes can be staged or discarded.');
    if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new UsageError('Reload the diff and choose again.');
    const { buffer } = await this.read({ path: file, kind });
    if (fingerprintOf(buffer) !== fingerprint) {
      throw new WorkflowError('The file changed since the diff was shown, so nothing was changed.', { hint: 'Look at the updated diff and choose again.' });
    }
    const raw = buffer.toString('latin1');
    const check = inspectPatch(raw);
    if (!check.allowed) throw new WorkflowError(check.reason);
    const { patch, lines } = buildPatch(raw, selection, { reverse: action !== 'stage' });
    const result = await this.#repo.git.run(['apply', ...plan[1], '--recount', '--whitespace=nowarn', '-'], { input: Buffer.from(patch, 'latin1') });
    if (result.code !== 0) {
      throw new WorkflowError('Git could not apply only these lines, so nothing was changed.', { hint: `Choose the whole hunk, or include the neighbouring changed lines. Git said: ${result.stderr.trim().split('\n')[0]}` });
    }
    return { lines };
  }
}
