import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopSession } from '../../desktop/session.js';
import { GitCapabilities } from '../../src/engine/capabilities.js';
import { withOperation } from '../../src/engine/context.js';
import { ExecutionEngine, Mode } from '../../src/engine/engine.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { GitNotFoundError, MissingDependencyError, OperationCancelledError, OperationTimeoutError, RepositoryBusyError, StaleStateError } from '../../src/utils/errors.js';
import { cleanupTemp, createRemote, createRepo, git, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

const windows = process.platform === 'win32';
const SLOW_SECONDS = windows ? 5 : 2;
const STOP_WITHIN_MS = windows ? 4000 : 1800;
const AFTER_SLOW_MS = SLOW_SECONDS * 1000 + 300;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function slowAlias(marker, seconds = SLOW_SECONDS) {
  return ['-c', `alias.slow=!sleep ${seconds}; touch '${marker.replaceAll('\\', '/')}'`, 'slow'];
}

describe('GitClient cancellation and timeouts', () => {
  it('stops Git and every process it started when cancelled', async () => {
    const repo = createRepo();
    const marker = path.join(tempDir(), 'finished');
    const controller = new AbortController();
    const client = new GitClient({ cwd: repo.dir });
    const started = Date.now();
    const running = client.run(slowAlias(marker), { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    await expect(running).rejects.toBeInstanceOf(OperationCancelledError);
    expect(Date.now() - started).toBeLessThan(STOP_WITHIN_MS);
    await wait(AFTER_SLOW_MS);
    expect(existsSync(marker)).toBe(false);
  });

  it('stops Git when a timeout runs out', async () => {
    const repo = createRepo();
    const marker = path.join(tempDir(), 'finished');
    await expect(new GitClient({ cwd: repo.dir }).run(slowAlias(marker), { timeout: 200 })).rejects.toBeInstanceOf(OperationTimeoutError);
    await wait(AFTER_SLOW_MS);
    expect(existsSync(marker)).toBe(false);
  });

  it('does not start Git when the operation is already cancelled', async () => {
    const repo = createRepo();
    const controller = new AbortController();
    controller.abort();
    await expect(new GitClient({ cwd: repo.dir }).run(['status'], { signal: controller.signal })).rejects.toBeInstanceOf(OperationCancelledError);
  });

  it('records each command of the surrounding operation', async () => {
    const repo = createRepo();
    const recorded = [];
    const operation = { signal: null, record: (entry) => recorded.push(entry) };
    const client = new GitClient({ cwd: repo.dir });
    await withOperation(operation, async () => {
      await client.run(['rev-parse', 'HEAD']);
      await client.run(['rev-parse', '--verify', 'no-such-ref']);
    });
    expect(recorded.map((entry) => [entry.args, entry.code !== 0])).toEqual([
      [['rev-parse', 'HEAD'], false],
      [['rev-parse', '--verify', 'no-such-ref'], true],
    ]);
    expect(recorded[0].stdout.trim()).toBe(repo.head());
    expect(recorded[1].stderr).toMatch(/needed a single revision/i);
  });

  it('reports fetch progress on the running operation and keeps it out of the recorded output', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    const other = path.join(tempDir(), 'other clone');
    git(path.dirname(other), ['clone', '-q', remote, other]);
    for (let i = 0; i < 40; i += 1) writeFileSync(path.join(other, `file-${i}.txt`), `${'x'.repeat(2000)}${i}\n`);
    git(other, ['add', '-A']);
    git(other, ['commit', '-q', '-m', 'feat: many files']);
    git(other, ['push', '-q', 'origin', 'main']);

    const handle = await Repository.open(new GitClient({ cwd: repo.dir }));
    const engine = new ExecutionEngine();
    const seen = [];
    engine.operations.on('change', (operation) => operation.progress && seen.push(operation.progress.phase));
    await engine.run({ repo: handle, type: 'fetch', mode: Mode.WRITE }, () => handle.sync.fetch());
    expect(seen.length).toBeGreaterThan(0);
    const [entry] = engine.operations.history();
    expect(entry.progress).toBeNull();
    expect(entry.commands.find((command) => command.args[0] === 'fetch').args).toContain('--progress');
    expect(entry.stderr).not.toMatch(/\d+% \(/);
  });

  it('reports a missing Git binary clearly', async () => {
    const client = new GitClient({ cwd: tempDir(), binary: path.join(tempDir(), 'no-git-here') });
    await expect(client.run(['--version'])).rejects.toBeInstanceOf(GitNotFoundError);
  });
});

describe('ExecutionEngine', () => {
  async function open() {
    const repo = createRepo();
    return { repo, handle: await Repository.open(new GitClient({ cwd: repo.dir })) };
  }

  it('runs reads concurrently but a write alone', async () => {
    const { handle } = await open();
    const engine = new ExecutionEngine();
    const timeline = [];
    const task = (name, ms) => async () => {
      timeline.push(`${name}+`);
      await wait(ms);
      timeline.push(`${name}-`);
    };
    await Promise.all([
      engine.run({ repo: handle, type: 'state', mode: Mode.READ }, task('r1', 40)),
      engine.run({ repo: handle, type: 'log', mode: Mode.READ }, task('r2', 40)),
      engine.run({ repo: handle, type: 'commit', mode: Mode.WRITE }, task('w', 10)),
      engine.run({ repo: handle, type: 'diff', mode: Mode.READ }, task('r3', 10)),
    ]);
    expect(timeline.slice(0, 2)).toEqual(['r1+', 'r2+']);
    const write = timeline.indexOf('w+');
    expect(timeline.indexOf('r1-')).toBeLessThan(write);
    expect(timeline.indexOf('r2-')).toBeLessThan(write);
    expect(timeline[write + 1]).toBe('w-');
    expect(timeline.indexOf('r3+')).toBeGreaterThan(write);
  });

  it('refuses to change the repository while another Git process holds its lock', async () => {
    const { repo, handle } = await open();
    writeFileSync(path.join(repo.dir, '.git', 'index.lock'), '');
    const engine = new ExecutionEngine();
    let ran = false;
    await expect(engine.run({ repo: handle, type: 'stage', mode: Mode.WRITE }, async () => (ran = true))).rejects.toBeInstanceOf(RepositoryBusyError);
    await expect(engine.run({ repo: handle, type: 'state', mode: Mode.READ }, async () => 'read')).resolves.toBe('read');
    expect(ran).toBe(false);
    expect(engine.operations.history()[0]).toMatchObject({ type: 'stage', status: 'failed', error: { category: 'busy', retryable: true } });
  });

  it('refuses a destructive action prepared for an older state', async () => {
    const { repo, handle } = await open();
    const seen = repo.head();
    repo.write('later.txt', 'x\n');
    repo.git(['add', 'later.txt']);
    repo.git(['commit', '-q', '-m', 'chore: made elsewhere']);
    const engine = new ExecutionEngine();
    let ran = false;
    await expect(engine.run({ repo: handle, type: 'reset', mode: Mode.DESTRUCTIVE, expect: { head: seen } }, async () => (ran = true))).rejects.toBeInstanceOf(StaleStateError);
    expect(ran).toBe(false);
    await expect(engine.run({ repo: handle, type: 'reset', mode: Mode.DESTRUCTIVE, expect: { head: repo.head() } }, async () => 'ok')).resolves.toBe('ok');
  });

  it('cancels the Git commands of a running operation', async () => {
    const { repo, handle } = await open();
    const engine = new ExecutionEngine();
    const marker = path.join(tempDir(), 'finished');
    engine.operations.on('start', (operation) => setTimeout(() => engine.operations.cancel(operation.id), 150));
    await expect(engine.run({ repo: handle, type: 'fetch', mode: Mode.WRITE }, () => handle.git.run(slowAlias(marker)))).rejects.toBeInstanceOf(OperationCancelledError);
    const [entry] = engine.operations.history();
    expect(entry).toMatchObject({ type: 'fetch', status: 'cancelled', cancelled: true });
    expect(entry.commands[0]).toMatchObject({ stopped: 'OperationCancelledError' });
    await wait(AFTER_SLOW_MS);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('DesktopSession through the engine', () => {
  async function setUp() {
    const session = new DesktopSession({ env: process.env, dataDir: tempDir() });
    const repo = createRepo();
    await session.open(repo.dir);
    return { session, repo };
  }

  it('keeps an operation history of what changed the repository', async () => {
    const { session, repo } = await setUp();
    repo.write('README.md', '# Changed\n');
    await session.call('state');
    await session.call('stage', { paths: ['README.md'] });
    const history = session.operations.history();
    expect(history.map((entry) => entry.type)).toEqual(['stage']);
    expect(history[0]).toMatchObject({ status: 'succeeded', repository: session.repository.root, label: 'Stage' });
    expect(history[0].commands.length).toBeGreaterThan(0);
  });

  it('protects a hard reset against a HEAD that moved in the meantime', async () => {
    const { session, repo } = await setUp();
    const shown = repo.head();
    repo.write('other.txt', 'y\n');
    repo.git(['add', 'other.txt']);
    repo.git(['commit', '-q', '-m', 'chore: from a terminal']);
    const moved = repo.head();
    repo.write('README.md', '# Uncommitted\n');
    await expect(session.call('reset', { sha: shown, mode: 'hard', expect: { head: shown } })).rejects.toBeInstanceOf(StaleStateError);
    expect(repo.head()).toBe(moved);
    expect(repo.read('README.md')).toBe('# Uncommitted\n');
  });

  it('answers reads while the session is idle and rejects unknown actions', async () => {
    const { session } = await setUp();
    const [state, log] = await Promise.all([session.call('state'), session.call('log', { limit: 1 })]);
    expect(state.repository.branch).toBe('main');
    expect(log.commits).toHaveLength(1);
    await expect(session.call('rm -rf', {})).rejects.toThrow(/Unknown action/);
  });

  it('describes the installed Git and optional tools', async () => {
    const { session } = await setUp();
    const capabilities = await session.capabilities();
    expect(capabilities.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(typeof capabilities.tools.lfs.available).toBe('boolean');
    expect(capabilities.features['ssh-signing']).toMatchObject({ requires: '2.34.0', supported: expect.any(Boolean) });
  });
});

describe('GitCapabilities', () => {
  it('reports tools that are not installed instead of failing', async () => {
    const repo = createRepo();
    const binary = new GitClient({ cwd: repo.dir }).binary;
    const capabilities = await GitCapabilities.probe(new GitClient({ cwd: repo.dir, env: { ...process.env, PATH: tempDir() }, binary }));
    expect(capabilities.hasTool('gpg')).toBe(false);
    expect(() => capabilities.requireTool('gpg')).toThrow(MissingDependencyError);
    expect(capabilities.tools.gpg.program).toBe('gpg');
  });
});
