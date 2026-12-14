import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { branchMatches, fillTemplate, normalizeCommand, ticketFrom } from '../../src/app/automation.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const node = process.execPath;

async function workspaceFor(dir) {
  const opened = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

const save = async (workspace, kind, item) => (await workspace.automationSave({ kind, item })).item;

describe('automation definitions', () => {
  it('parses commands into argument lists and only uses the shell when turned on', () => {
    expect(normalizeCommand({ name: 'Lint', line: 'npm run "lint all" --fix' })).toMatchObject({ shell: false, argv: ['npm', 'run', 'lint all', '--fix'], script: null, timeoutSeconds: 600 });
    expect(normalizeCommand({ name: 'Both', line: 'make test && make lint', shell: true })).toMatchObject({ shell: true, argv: null, script: 'make test && make lint' });
    expect(() => normalizeCommand({ name: 'Up', line: 'ls', directory: '../elsewhere' })).toThrow(/inside the repository/);
    expect(() => normalizeCommand({ name: 'Abs', line: 'ls', directory: '/etc' })).toThrow(/inside the repository/);
    expect(() => normalizeCommand({ name: 'Slow', line: 'ls', timeoutSeconds: 0 })).toThrow(/between 1 and 3600/);
    expect(() => normalizeCommand({ name: 'Two\nlines', line: 'ls' })).toThrow(/single line/);
    expect(() => normalizeCommand({ name: 'Open', line: 'echo "unclosed' })).toThrow(/unclosed/);
  });

  it('fills templates and matches protected branch patterns', () => {
    expect(ticketFrom('feature/ABC-123-login')).toBe('ABC-123');
    expect(ticketFrom('fix/456-crash')).toBe('456');
    expect(fillTemplate({ type: 'fix', scope: '', description: '{ticket}: ', body: 'Branch {branch}', footer: 'Refs {ticket}' }, { branch: 'fix/PAY-9-rounding' })).toEqual({ type: 'fix', scope: '', description: 'PAY-9: ', body: 'Branch fix/PAY-9-rounding', footer: 'Refs PAY-9' });
    expect(branchMatches('release/*', 'release/1.2')).toBe(true);
    expect(branchMatches('main', 'main-old')).toBe(false);
    expect(branchMatches('a.b', 'axb')).toBe(false);
  });

  it('saves per repository, refuses duplicates and keeps commands that checks use', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo.dir);
    const command = await save(workspace, 'command', { name: 'Tests', argv: [node, '-e', 'process.exit(0)'] });
    await expect(save(workspace, 'command', { name: 'tests', argv: [node] })).rejects.toThrow(/already one named/);
    const check = await save(workspace, 'check', { name: 'Run tests', stage: 'pre-commit', kind: 'command', commandId: command.id });
    await expect(workspace.automationRemove({ kind: 'command', id: command.id })).rejects.toThrow(/used by check “Run tests”/);
    await expect(save(workspace, 'check', { name: 'Bad', stage: 'pre-commit', kind: 'command', commandId: 'nope' })).rejects.toThrow(/saved commands/);
    await expect(save(workspace, 'workflow', { name: 'Empty', steps: [] })).rejects.toThrow(/at least one step/);
    await workspace.automationRemove({ kind: 'check', id: check.id });
    await workspace.automationRemove({ kind: 'command', id: command.id });

    const other = await workspaceFor(createRepo().dir);
    await save(workspace, 'template', { name: 'Bug fix', type: 'fix', description: '{ticket}' });
    const mine = await workspace.automation();
    const theirs = await other.automation();
    expect(mine.commands).toEqual([]);
    expect(theirs.templates.map((entry) => entry.name)).toEqual(['Bug fix']);
    const stored = JSON.parse(readFileSync(new WorkflowServices(process.env).home.root + '/config/automation.json', 'utf8'));
    expect(stored.version).toBe(1);
  });
});

describe('running commands', () => {
  it('runs without a shell, in a folder of the repository, and never interprets shell syntax', async () => {
    const repo = createRepo({ files: { 'ñ dir/sub folder/keep.txt': 'x\n' } });
    const workspace = await workspaceFor(repo.dir);
    const where = await save(workspace, 'command', { name: 'Where', argv: [node, '-e', 'console.log(process.cwd())'], directory: 'ñ dir/sub folder' });
    const result = await workspace.commandRun({ id: where.id });
    expect(result).toMatchObject({ ok: true, code: 0, shell: false });
    expect(result.stdout.trim().endsWith(path.join('ñ dir', 'sub folder'))).toBe(true);

    const literal = await save(workspace, 'command', { name: 'Literal', argv: [node, '-e', 'console.log(process.argv.slice(1).join("|"))', '; touch pwned', '$(touch pwned2)', '&&', 'echo'] });
    const echoed = await workspace.commandRun({ id: literal.id });
    expect(echoed.stdout.trim()).toBe('; touch pwned|$(touch pwned2)|&&|echo');
    expect(existsSync(path.join(repo.dir, 'pwned'))).toBe(false);
    expect(existsSync(path.join(repo.dir, 'pwned2'))).toBe(false);

    const failing = await save(workspace, 'command', { name: 'Fails', argv: [node, '-e', 'console.error("broken"); process.exit(3)'] });
    expect(await workspace.commandRun({ id: failing.id })).toMatchObject({ ok: false, code: 3, stderr: expect.stringContaining('broken') });

    const missing = await save(workspace, 'command', { name: 'Missing', argv: ['definitely-not-a-program-xyz'] });
    await expect(workspace.commandRun({ id: missing.id })).rejects.toThrow();
  });

  it('runs a shell command only when it was saved with the shell turned on', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo.dir);
    const shell = await save(workspace, 'command', { name: 'Shell', shell: true, line: 'echo one && echo two' });
    const result = await workspace.commandRun({ id: shell.id });
    expect(result).toMatchObject({ ok: true, shell: true });
    expect(result.stdout.replace(/\r/g, '').trim().split('\n').map((line) => line.trim())).toEqual(['one', 'two']);
    const listed = (await workspace.automation()).commands.find((entry) => entry.id === shell.id);
    expect(listed).toMatchObject({ mayModify: true, display: 'echo one && echo two' });
  });
});

describe('checks', () => {
  it('blocks on protected branches, forbidden text and big files, and only warns when not blocking', async () => {
    const repo = createRepo({ files: { 'a.txt': 'a\n' } });
    const branch = repo.git(['branch', '--show-current']).trim();
    const workspace = await workspaceFor(repo.dir);
    await save(workspace, 'check', { name: 'No direct commits', stage: 'pre-commit', kind: 'protected-branch', branches: `${branch}, release/*` });
    await save(workspace, 'check', { name: 'No debug', stage: 'pre-commit', kind: 'forbidden-text', text: 'console.log' });
    await save(workspace, 'check', { name: 'Small files', stage: 'pre-commit', kind: 'max-file-size', limitKb: 1, blocking: false });
    repo.write('src/app ñ.js', 'const a = 1;\nconsole.log(a);\n');
    repo.write('big.bin', 'x'.repeat(3000));
    repo.git(['add', '.']);
    const result = await workspace.checksRun({ stage: 'pre-commit' });
    expect(result.blocked).toBe(true);
    expect(result.warnings).toBe(1);
    const byName = Object.fromEntries(result.results.map((entry) => [entry.name, entry]));
    expect(byName['No direct commits']).toMatchObject({ status: 'failed', message: expect.stringContaining(`directly to ${branch}`) });
    expect(byName['No debug']).toMatchObject({ status: 'failed', message: expect.stringContaining('src/app ñ.js:2') });
    expect(byName['Small files']).toMatchObject({ status: 'warning', message: expect.stringContaining('big.bin (3 KB)') });
    expect((await workspace.checksRun({ stage: 'pre-push' })).results).toEqual([]);

    repo.git(['switch', '-q', '-c', 'feature/x']);
    repo.git(['reset', '-q']);
    repo.git(['add', 'a.txt']);
    expect((await workspace.checksRun({ stage: 'pre-commit' })).blocked).toBe(false);
  });

  it('runs command checks and checks unpushed commits before a push', async () => {
    const repo = createRepo({ files: { 'a.txt': 'a\n' } });
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'HEAD']);
    repo.write('b.txt', 'TODO: remove\n');
    repo.git(['add', 'b.txt']);
    repo.git(['commit', '-q', '-m', 'b']);
    const workspace = await workspaceFor(repo.dir);
    const tests = await save(workspace, 'command', { name: 'Tests', argv: [node, '-e', 'console.log("3 failed"); process.exit(1)'] });
    await save(workspace, 'check', { name: 'Tests pass', stage: 'pre-push', kind: 'command', commandId: tests.id });
    await save(workspace, 'check', { name: 'No TODO', stage: 'pre-push', kind: 'forbidden-text', text: 'TODO' });
    const result = await workspace.checksRun({ stage: 'pre-push' });
    expect(result.results.map((entry) => [entry.name, entry.status])).toEqual([['Tests pass', 'failed'], ['No TODO', 'failed']]);
    expect(result.results[0].output).toBe('3 failed');
    expect(result.results[1].message).toContain('b.txt:1');
  });
});

describe('workflows and templates', () => {
  it('runs workflow steps one by one and refuses to push when pre-push checks fail', async () => {
    const repo = createRepo({ files: { 'a.txt': 'a\n' } });
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'HEAD']);
    repo.git(['commit', '-q', '--allow-empty', '-m', 'local']);
    const workspace = await workspaceFor(repo.dir);
    const build = await save(workspace, 'command', { name: 'Build', argv: [node, '-e', 'console.log("built")'] });
    const gate = await save(workspace, 'check', { name: 'Gate', stage: 'pre-push', kind: 'forbidden-text', text: 'never-present-text' });
    const flow = await save(workspace, 'workflow', { name: 'Ship', steps: [{ kind: 'command', commandId: build.id }, { kind: 'checks', stage: 'pre-push' }, { kind: 'fetch' }, { kind: 'push' }] });
    const results = [];
    for (let index = 0; index < flow.steps.length; index += 1) results.push(await workspace.workflowStep({ id: flow.id, index }));
    expect(results.map((entry) => entry.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(results[0].output).toBe('built');
    const branch = repo.git(['branch', '--show-current']).trim();
    expect(repo.git(['--git-dir', remote, 'log', '-1', '--format=%s', branch]).trim()).toBe('local');

    await save(workspace, 'check', { ...gate, text: 'local' });
    repo.write('c.txt', 'local change\n');
    repo.git(['add', 'c.txt']);
    repo.git(['commit', '-q', '-m', 'second']);
    const blocked = await workspace.workflowStep({ id: flow.id, index: 3 });
    expect(blocked).toMatchObject({ status: 'failed', message: expect.stringContaining('pre-push checks failed (Gate)') });
    expect(repo.git(['--git-dir', remote, 'log', '-1', '--format=%s', branch]).trim()).toBe('local');
    await expect(workspace.workflowStep({ id: flow.id, index: 9 })).rejects.toThrow(/step does not exist/);
  });

  it('fills templates from the branch and reads Git’s commit.template', async () => {
    const repo = createRepo();
    repo.git(['switch', '-q', '-c', 'feature/WEB-42-login']);
    const templateFile = path.join(repo.dir, '.gitmessage');
    writeFileSync(templateFile, '# comment\nWhy:\n\nHow:\n');
    repo.git(['config', 'commit.template', '.gitmessage']);
    const workspace = await workspaceFor(repo.dir);
    const template = await save(workspace, 'template', { name: 'Feature', type: 'feat', description: '{ticket} ', footer: 'Refs: {ticket}' });
    expect(await workspace.templateFill({ id: template.id })).toEqual({ type: 'feat', scope: '', description: 'WEB-42', body: '', footer: 'Refs: WEB-42' });
    const automation = await workspace.automation();
    expect(automation.gitTemplate).toMatchObject({ text: 'Why:\n\nHow:', error: null });
    mkdirSync(path.join(repo.dir, 'unused'), { recursive: true });
  });
});
