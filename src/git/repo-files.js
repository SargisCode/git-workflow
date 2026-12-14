import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

const FILES = Object.freeze({ gitignore: '.gitignore', gitattributes: '.gitattributes' });
const SIZE_LIMIT = 1024 * 1024;
const PREVIEW_LIMIT = 500;
const ATTRIBUTE = /^(-|!)?[A-Za-z0-9_.][A-Za-z0-9_.-]*(=\S+)?$/;
const KNOWN_VALUES = Object.freeze({ eol: ['lf', 'crlf'], text: ['auto'], 'working-tree-encoding': null });

export const IGNORE_SUGGESTIONS = Object.freeze([
  { pattern: 'node_modules/', detail: 'Installed npm packages.' },
  { pattern: '.DS_Store', detail: 'Folder settings macOS creates in every folder.' },
  { pattern: 'Thumbs.db', detail: 'Thumbnail cache Windows creates.' },
  { pattern: '*.log', detail: 'Log files anywhere in the repository.' },
  { pattern: 'dist/', detail: 'Build output folders named dist.' },
  { pattern: 'build/', detail: 'Build output folders named build.' },
  { pattern: 'coverage/', detail: 'Test coverage reports.' },
  { pattern: '.env', detail: 'Local environment files that often hold secrets.' },
  { pattern: '.env.*', detail: 'Variants such as .env.local.' },
  { pattern: '.idea/', detail: 'JetBrains IDE settings.' },
  { pattern: '.vscode/', detail: 'VS Code settings.' },
  { pattern: '*.tmp', detail: 'Temporary files.' },
]);

export const ATTRIBUTE_SUGGESTIONS = Object.freeze([
  { pattern: '* text=auto', detail: 'Let Git normalize line endings of text files.' },
  { pattern: '*.sh text eol=lf', detail: 'Shell scripts always use LF line endings.' },
  { pattern: '*.bat text eol=crlf', detail: 'Windows batch files always use CRLF line endings.' },
  { pattern: '*.png binary', detail: 'Treat PNG images as binary: no diff, no line-ending changes.' },
  { pattern: '*.jpg binary', detail: 'Treat JPEG images as binary.' },
  { pattern: '*.pdf binary', detail: 'Treat PDF files as binary.' },
  { pattern: '*.lock -diff', detail: 'Do not show diffs for lock files.' },
  { pattern: 'CHANGELOG.md merge=union', detail: 'Keep lines from both sides when merging the changelog.' },
  { pattern: '*.psd filter=lfs diff=lfs merge=lfs -text', detail: 'Store Photoshop files with Git LFS.' },
]);

export const IGNORE_HELP = Object.freeze([
  ['name', 'Ignores files and folders with that name anywhere.'],
  ['/name', 'Only at the top of the repository.'],
  ['name/', 'Only folders, not files.'],
  ['*.ext', '* matches anything except /.'],
  ['**/name', 'In any folder; a/**/b matches a/b, a/x/b, a/x/y/b.'],
  ['!name', 'Do not ignore something an earlier line ignored. It cannot bring back a file inside an ignored folder.'],
  ['# text', 'A comment.'],
]);

const hash = (text) => createHash('sha256').update(text).digest('hex');

export function validateAttributes(text) {
  const problems = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    if (line.startsWith('[attr]')) return;
    const tokens = line.match(/"(?:\\.|[^"\\])*"|\S+/g) ?? [];
    const [pattern, ...attributes] = tokens;
    if (pattern.startsWith('!')) problems.push({ line: index + 1, message: 'Negative patterns (starting with !) are not allowed in .gitattributes.' });
    if (!attributes.length) problems.push({ line: index + 1, message: `“${pattern}” has no attributes after it.` });
    for (const attribute of attributes) {
      if (!ATTRIBUTE.test(attribute)) {
        problems.push({ line: index + 1, message: `“${attribute}” is not a valid attribute. Use name, -name, !name or name=value.` });
        continue;
      }
      const [name, value] = attribute.replace(/^[-!]/, '').split('=');
      const allowed = KNOWN_VALUES[name];
      if (value !== undefined && allowed && !allowed.includes(value)) problems.push({ line: index + 1, message: `${name}=${value} is not a value Git understands; use ${allowed.map((entry) => `${name}=${entry}`).join(' or ')}.` });
    }
  });
  return problems;
}

export class RepoFilesService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  #file(kind) {
    const name = FILES[kind];
    if (!name) throw new UsageError('Choose .gitignore or .gitattributes.');
    return path.join(this.#repo.root, name);
  }

  read(kind) {
    const file = this.#file(kind);
    if (!existsSync(file)) return { kind, path: file, exists: false, text: '', hash: hash(''), suggestions: this.#suggestions(kind) };
    if (statSync(file).size > SIZE_LIMIT) throw new UsageError(`${path.basename(file)} is larger than 1 MB; edit it in your editor.`);
    const text = readFileSync(file, 'utf8');
    return { kind, path: file, exists: true, text, hash: hash(text), suggestions: this.#suggestions(kind) };
  }

  #suggestions(kind) {
    return kind === 'gitignore' ? { patterns: IGNORE_SUGGESTIONS, help: IGNORE_HELP } : { patterns: ATTRIBUTE_SUGGESTIONS, help: [] };
  }

  write(kind, { text, hash: expected } = {}) {
    if (typeof text !== 'string' || text.includes('\0') || text.length > SIZE_LIMIT) throw new UsageError('The file text is not valid.');
    const current = this.read(kind);
    if (expected !== current.hash) throw new UsageError(`${path.basename(current.path)} changed on disk after you opened it. Reopen it to see the new version.`);
    if (kind === 'gitattributes') {
      const problems = validateAttributes(text);
      if (problems.length) throw new UsageError(`Line ${problems[0].line}: ${problems[0].message}`);
    }
    const temporary = `${current.path}.git-workflow-${process.pid}.tmp`;
    writeFileSync(temporary, text);
    renameSync(temporary, current.path);
    return this.read(kind);
  }

  async #list(args, input) {
    const out = await this.#git.output(args, { trim: false, input });
    return out.split('\0').filter(Boolean);
  }

  async previewIgnore(text) {
    if (typeof text !== 'string' || text.includes('\0') || text.length > SIZE_LIMIT) throw new UsageError('The file text is not valid.');
    const folder = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-ignore-'));
    const patterns = path.join(folder, 'patterns');
    try {
      writeFileSync(patterns, text);
      const ignored = await this.#list(['ls-files', '-z', '--others', '--ignored', '--directory', `--exclude-from=${patterns}`]);
      const tracked = await this.#list(['ls-files', '-z', '--cached', '--ignored', `--exclude-from=${patterns}`]);
      return { ignored: ignored.slice(0, PREVIEW_LIMIT), ignoredTotal: ignored.length, tracked: tracked.slice(0, PREVIEW_LIMIT), trackedTotal: tracked.length };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  async checkPath(file) {
    if (typeof file !== 'string' || !file.trim() || file.includes('\0') || path.isAbsolute(file)) throw new UsageError('Enter a path relative to the repository root.');
    const relative = file.trim().replaceAll('\\', '/');
    const tracked = (await this.#git.run(['ls-files', '--error-unmatch', '--', relative])).code === 0;
    const ignore = await this.#git.run(['check-ignore', '-v', '-n', '--no-index', '--', relative]);
    let rule = null;
    const match = /^(.*?):(\d+):(.*)\t/.exec(ignore.stdout);
    if (match && match[3]) rule = { source: match[1], line: Number(match[2]), pattern: match[3], negated: match[3].startsWith('!') };
    const attributes = (await this.#list(['check-attr', '-z', '-a', '--', relative])).reduce((list, value, index, all) => {
      if (index % 3 === 0) list.push({ name: all[index + 1], value: all[index + 2] });
      return list;
    }, []);
    return { path: relative, exists: existsSync(path.join(this.#repo.root, relative)), tracked, ignored: Boolean(rule && !rule.negated), rule, attributes };
  }
}
