import { describe, expect, it } from 'vitest';
import { classifyError } from '../../src/engine/classify.js';
import { ReadWriteLock } from '../../src/engine/lock.js';
import { OperationManager } from '../../src/engine/operations.js';
import { executableNames, pathEntries } from '../../src/git/git-client.js';
import {
  ConfigError,
  GitError,
  GitNotFoundError,
  MissingDependencyError,
  OperationCancelledError,
  OperationTimeoutError,
  RepositoryBusyError,
  StaleStateError,
  UsageError,
} from '../../src/utils/errors.js';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

describe('ReadWriteLock', () => {
  it('lets readers overlap', async () => {
    const lock = new ReadWriteLock();
    const gate = deferred();
    let running = 0;
    let peak = 0;
    const reader = () => lock.read(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await gate.promise;
      running -= 1;
    });
    const all = Promise.all([reader(), reader(), reader()]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    gate.resolve();
    await all;
    expect(peak).toBe(3);
  });

  it('runs a writer alone and keeps arrival order around it', async () => {
    const lock = new ReadWriteLock();
    const order = [];
    const gate = deferred();
    const first = lock.read(async () => {
      order.push('read-1 start');
      await gate.promise;
      order.push('read-1 end');
    });
    const writer = lock.write(async () => order.push('write'));
    const late = lock.read(async () => order.push('read-2'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(['read-1 start']);
    gate.resolve();
    await Promise.all([first, writer, late]);
    expect(order).toEqual(['read-1 start', 'read-1 end', 'write', 'read-2']);
  });

  it('releases the lock when a task throws', async () => {
    const lock = new ReadWriteLock();
    await expect(lock.write(async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');
    await expect(lock.write(async () => 'next')).resolves.toBe('next');
    expect(lock.state).toEqual({ readers: 0, writing: false, waiting: 0 });
  });
});

describe('classifyError', () => {
  const gitError = (stderr) => new GitError('git failed', { stderr });

  it.each([
    [new OperationCancelledError(), 'cancelled'],
    [new OperationTimeoutError(5), 'timeout'],
    [new RepositoryBusyError('busy'), 'busy'],
    [new StaleStateError('stale'), 'stale'],
    [new UsageError('bad'), 'usage'],
    [new ConfigError('bad config'), 'config'],
    [new GitNotFoundError(), 'missing-dependency'],
    [new MissingDependencyError('git-lfs'), 'missing-dependency'],
    [gitError("fatal: Unable to create '/r/.git/index.lock': File exists."), 'busy'],
    [gitError('CONFLICT (content): Merge conflict in a.txt'), 'conflict'],
    [gitError('error: Your local changes to the following files would be overwritten by checkout'), 'dirty'],
    [gitError('fatal: Authentication failed for https://example.invalid/'), 'auth'],
    [gitError('fatal: unable to access: Could not resolve host: example.invalid'), 'network'],
    [gitError('fatal: bad revision'), 'git'],
    [new TypeError('oops'), 'internal'],
  ])('classifies %s', (error, category) => {
    expect(classifyError(error).category).toBe(category);
  });

  it('marks transient failures as retryable', () => {
    expect(classifyError(new RepositoryBusyError('busy')).retryable).toBe(true);
    expect(classifyError(new UsageError('bad')).retryable).toBe(false);
  });
});

describe('OperationManager', () => {
  it('records the lifecycle of a successful operation', async () => {
    let clock = 1000;
    const manager = new OperationManager({ now: () => clock });
    const events = [];
    manager.on('start', (operation) => events.push(['start', operation.status]));
    manager.on('finish', (operation) => events.push(['finish', operation.status]));
    const value = await manager.run({ type: 'merge', repository: '/repo' }, async (operation) => {
      operation.record({ args: ['merge', 'x'], startedAt: 1000, finishedAt: 1200, code: 0, stdout: 'Fast-forward\n', stderr: '' });
      clock = 1500;
      return 42;
    });
    expect(value).toBe(42);
    expect(events).toEqual([['start', 'running'], ['finish', 'succeeded']]);
    const [entry] = manager.history();
    expect(entry).toMatchObject({ type: 'merge', repository: '/repo', status: 'succeeded', exitCode: 0, startedAt: 1000, finishedAt: 1500, durationMs: 500, stdout: 'Fast-forward\n', cancelled: false });
    expect(entry.commands).toEqual([{ program: 'git', shell: false, args: ['merge', 'x'], startedAt: 1000, finishedAt: 1200, code: 0, stopped: null }]);
    expect(manager.active()).toEqual([]);
  });

  it('keeps failed reads but not successful ones', async () => {
    const manager = new OperationManager();
    await manager.run({ type: 'state', kind: 'read' }, async () => 'fine');
    await expect(manager.run({ type: 'log', kind: 'read' }, async () => {
      throw new UsageError('Choose a branch.');
    })).rejects.toThrow('Choose a branch.');
    expect(manager.history().map((entry) => [entry.type, entry.status, entry.error?.category])).toEqual([['log', 'failed', 'usage']]);
  });

  it('cancels a running operation through its signal', async () => {
    const manager = new OperationManager();
    let id;
    manager.on('start', (operation) => (id = operation.id));
    const running = manager.run({ type: 'fetch' }, (operation) => new Promise((_resolve, reject) => {
      operation.signal.addEventListener('abort', () => reject(operation.signal.reason));
    }));
    expect(manager.cancel(id)).toBe(true);
    await expect(running).rejects.toBeInstanceOf(OperationCancelledError);
    expect(manager.get(id)).toMatchObject({ status: 'cancelled', cancelled: true, error: { category: 'cancelled' } });
    expect(() => manager.cancel(id)).toThrow(/no longer running/);
  });

  it('refuses to cancel an operation that must not be interrupted', async () => {
    const manager = new OperationManager();
    const gate = deferred();
    let id;
    manager.on('start', (operation) => (id = operation.id));
    const running = manager.run({ type: 'commit', cancellable: false }, () => gate.promise);
    expect(() => manager.cancel(id)).toThrow(/cannot be cancelled/);
    expect(manager.cancelAll()).toBe(0);
    gate.resolve();
    await running;
  });

  it('times out through the same signal', async () => {
    const manager = new OperationManager();
    const running = manager.run({ type: 'fetch', timeout: 20 }, (operation) => new Promise((_resolve, reject) => {
      operation.signal.addEventListener('abort', () => reject(operation.signal.reason));
    }));
    await expect(running).rejects.toBeInstanceOf(OperationTimeoutError);
    expect(manager.history()[0]).toMatchObject({ status: 'timed-out', error: { category: 'timeout' } });
  });

  it('bounds the history', async () => {
    const manager = new OperationManager({ historyLimit: 3 });
    for (let i = 0; i < 5; i += 1) await manager.run({ type: `op${i}` }, async () => null);
    expect(manager.history().map((entry) => entry.type)).toEqual(['op4', 'op3', 'op2']);
  });
});

describe('cross-platform executable lookup', () => {
  it('uses PATHEXT on Windows', () => {
    expect(executableNames('git', { PATHEXT: '.EXE;.CMD' }, 'win32')).toEqual(['git.exe', 'git.cmd']);
    expect(executableNames('git.exe', { PATHEXT: '.EXE' }, 'win32')).toEqual(['git.exe']);
    expect(executableNames('git', {}, 'darwin')).toEqual(['git']);
  });

  it('reads PATH with the separator and spelling of each platform', () => {
    expect(pathEntries({ Path: 'C:\\Git\\cmd;relative;D:\\Tools' }, 'win32')).toEqual(['C:\\Git\\cmd', 'D:\\Tools']);
    expect(pathEntries({ PATH: '/usr/bin:relative:/opt/bin' }, 'linux')).toEqual(['/usr/bin', '/opt/bin']);
    expect(pathEntries({}, 'linux')).toEqual([]);
  });
});
