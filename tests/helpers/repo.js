import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  existsSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { formatRepositoryConfig } from '../../src/config/format.js';
import { main } from '../../src/index.js';
import { createMemoryLogger } from '../../src/utils/logger.js';
import { WorkflowHome } from '../../src/config/home.js';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const FIXTURES = path.join(PACKAGE_ROOT, 'tests/fixtures');
export const DEFAULT_CONFIG = JSON.parse(
  readFileSync(path.join(FIXTURES, 'git-workflow.json'), 'utf8'),
);

const created = [];

/** Remove every temporary directory created by these helpers. */
export function cleanupTemp() {
  while (created.length) rmSync(created.pop(), { recursive: true, force: true });
  // Configuration and state written for those repositories (under the test HOME).
  rmSync(new WorkflowHome(process.env).root, { recursive: true, force: true });
}

export function tempDir(prefix = 'gw-') {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

/** Run git synchronously in `cwd` and return trimmed stdout. */
export function git(cwd, args, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  }).trimEnd();
}

/**
 * Create a temporary repository.
 * @param {{ files?: Record<string, string>, config?: object | null, commit?: boolean }} [options]
 */
export function createRepo({ files, config = DEFAULT_CONFIG, commit = true } = {}) {
  // Every test repository lives in a path with spaces and non-ASCII characters.
  const dir = path.join(tempDir('gw-repo-'), 'my repo ñ');
  mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  const initial = files ?? {
    'frontend/app.js': 'export const app = 1;\n',
    'frontend/styles.css': 'body {}\n',
    'backend/server.js': 'export const server = 1;\n',
    'backend/auth.js': 'export const auth = 1;\n',
    'docs/guide.md': '# Guide\n',
    'package.json': '{ "name": "demo" }\n',
    'package-lock.json': '{}\n',
    'README.md': '# Demo\n',
  };
  const repo = makeHandle(dir);
  for (const [file, content] of Object.entries(initial)) repo.write(file, content);
  if (config) repo.writeConfig(config);
  if (commit) {
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'chore: initial commit']);
  }
  return repo;
}

function makeHandle(dir) {
  const abs = (file) => path.join(dir, file);
  return {
    dir,
    git: (args, options) => git(dir, args, options),
    write(file, content) {
      mkdirSync(path.dirname(abs(file)), { recursive: true });
      writeFileSync(abs(file), content);
    },
    read: (file) => readFileSync(abs(file), 'utf8'),
    exists: (file) => existsSync(abs(file)),
    remove: (file) => rmSync(abs(file), { recursive: true, force: true }),
    rename: (from, to) => {
      mkdirSync(path.dirname(abs(to)), { recursive: true });
      renameSync(abs(from), abs(to));
    },
    /** Staged changes as "STATUS\tpath" lines (renames detected). */
    staged() {
      const out = execFileSync('git', ['diff', '--cached', '--name-status', '-z', '-M'], {
        cwd: dir,
      });
      const fields = out
        .toString('utf8')
        .split('\0')
        .filter((f) => f !== '');
      const lines = [];
      for (let i = 0; i < fields.length; i += 1) {
        const status = fields[i];
        if (status.startsWith('R') || status.startsWith('C')) {
          lines.push(`${status[0]}\t${fields[i + 1]} -> ${fields[i + 2]}`);
          i += 2;
        } else {
          lines.push(`${status}\t${fields[i + 1]}`);
          i += 1;
        }
      }
      return lines.sort();
    },
    /** Exact index contents, for "nothing changed" assertions. */
    index: () => git(dir, ['ls-files', '--stage', '-z']),
    /** Repository configuration file for this repository (outside the repository). */
    configFile: () => path.join(new WorkflowHome(process.env).repositoriesDir, `${path.basename(path.dirname(dir))}.conf`),
    /** Write the configuration for this repository, matched by its path. */
    writeConfig(settings, { matches = [`path:${dir}`] } = {}) {
      const file = this.configFile();
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, formatRepositoryConfig({ matches, settings }));
      return file;
    },
    writeConfigText(text) {
      const file = this.configFile();
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      return file;
    },
    statePath: () => path.join(new WorkflowHome(process.env).stateDir, `${repositoryId(dir)}.json`),
    readState() {
      const file = path.join(new WorkflowHome(process.env).stateDir, `${repositoryId(dir)}.json`);
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    },
    head: () => git(dir, ['rev-parse', 'HEAD']),
    lastMessage: () => git(dir, ['log', '-1', '--format=%B']).trim(),
  };
}

/** Same identity Repository.open() computes: shared Git directory + worktree root. */
export function repositoryId(dir) {
  const [root, common] = git(dir, [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-common-dir',
  ]).split('\n');
  return createHash('sha256')
    .update(`${realpathSync(common)}\0${realpathSync(root)}`)
    .digest('hex');
}

/** Every file git-workflow owns (config and state) under the test HOME. */
export function workflowFiles() {
  return new WorkflowHome(process.env).root;
}

/** Bare repository to use as a remote. */
export function createRemote() {
  const dir = tempDir('gw-remote-');
  git(dir, ['init', '-q', '--bare', '-b', 'main']);
  return dir;
}

/**
 * Scripted replacement for the interactive UI. Each prompt answer is a value, an array
 * of values (consumed in order) or a function receiving the prompt options.
 * Unexpected prompts fail the test.
 */
export function scriptedUi(answers = {}) {
  const calls = [];
  const ask = (name) => async (options) => {
    calls.push({ name, options });
    if (!(name in answers)) throw new Error(`Unexpected prompt "${name}"`);
    const answer = answers[name];
    if (Array.isArray(answer)) {
      if (answer.length === 0) throw new Error(`No answers left for prompt "${name}"`);
      const next = answer.shift();
      return typeof next === 'function' ? next(options) : next;
    }
    return typeof answer === 'function' ? answer(options) : answer;
  };
  const show = (name) => (options) => {
    calls.push({ name, options });
  };
  return {
    calls,
    called: (name) => calls.filter((call) => call.name === name),
    showChangeSummary: show('showChangeSummary'),
    selectArea: ask('selectArea'),
    selectAreas: ask('selectAreas'),
    selectFiles: ask('selectFiles'),
    selectHunkFiles: ask('selectHunkFiles'),
    selectComponent: ask('selectComponent'),
    showComponentReview: show('showComponentReview'),
    showStagingPreview: show('showStagingPreview'),
    choosePartialHandling: ask('choosePartialHandling'),
    confirmStaging: ask('confirmStaging'),
    showStagedAnalysis: show('showStagedAnalysis'),
    showInconsistencies: show('showInconsistencies'),
    reviewInconsistencies: ask('reviewInconsistencies'),
    showStagedFiles: show('showStagedFiles'),
    selectScope: ask('selectScope'),
    selectCommitType: ask('selectCommitType'),
    inputDescription: ask('inputDescription'),
    showCommitPreview: show('showCommitPreview'),
    confirmCommit: ask('confirmCommit'),
    editDraft: ask('editDraft'),
    showPushSummary: show('showPushSummary'),
    confirmPush: ask('confirmPush'),
    confirmSetUpstream: ask('confirmSetUpstream'),
    selectRemote: ask('selectRemote'),
    selectPushComponent: ask('selectPushComponent'),
    confirmComponentPush: ask('confirmComponentPush'),
    showComponentPushPlan: show('showComponentPushPlan'),
    showConfigProposal: show('showConfigProposal'),
    confirmWriteConfig: ask('confirmWriteConfig'),
    confirmUnregister: ask('confirmUnregister'),
    confirmMoveRegistration: ask('confirmMoveRegistration'),
  };
}

const quietTerminal = () => {
  const sink = {
    chunks: [],
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
  };
  return { stdin: 'ignore', stdout: sink, stderr: sink };
};

/**
 * Run the CLI in-process with a scripted UI.
 * @returns {Promise<{ code: number, output: string, logger: ReturnType<typeof createMemoryLogger>, gitOutput: string }>}
 */
export async function run(args, { cwd, ui = scriptedUi(), env } = {}) {
  const logger = createMemoryLogger();
  const terminal = quietTerminal();
  const code = await main(args, { cwd, ui, logger, terminal, env });
  return { code, output: logger.output(), logger, gitOutput: terminal.stdout.chunks.join('') };
}
