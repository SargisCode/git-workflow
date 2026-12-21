import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QuitGuard } from '../../../desktop/quit.js';

const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('quitting', () => {
  let workspace;
  let options;

  beforeEach(() => {
    workspace = { isIdle: false, quitQuestion: () => 'These processes are stopped: api.', shutdown: vi.fn(async () => ({ failed: [] })), shutdownNow: vi.fn() };
    options = { workspace, ask: vi.fn(async () => true), onStopping: vi.fn(), onKeepOpen: vi.fn(), quit: vi.fn(), log: vi.fn(), platform: 'darwin' };
  });

  const openQuestion = () => {
    options.ask = vi.fn((_detail, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(false))));
    return new QuitGuard(options);
  };

  it('closes at once when nothing runs', () => {
    workspace.isIdle = true;
    expect(new QuitGuard(options).allows()).toBe(true);
    expect(workspace.shutdownNow).toHaveBeenCalledOnce();
    expect(options.ask).not.toHaveBeenCalled();
  });

  it('asks, stops everything and then quits', async () => {
    const guard = new QuitGuard(options);
    expect(guard.allows()).toBe(false);
    await settled();
    expect(workspace.shutdown).toHaveBeenCalledOnce();
    expect(options.quit).toHaveBeenCalledOnce();
    expect(guard.allows()).toBe(true);
  });

  it('stays open when the question is cancelled, and asks again next time', async () => {
    options.ask = vi.fn(async () => false);
    const guard = new QuitGuard(options);
    guard.allows();
    await settled();
    expect(options.onKeepOpen).toHaveBeenCalledOnce();
    expect(options.quit).not.toHaveBeenCalled();
    guard.allows();
    await settled();
    expect(options.ask).toHaveBeenCalledTimes(2);
    expect(workspace.shutdown).not.toHaveBeenCalled();
  });

  it('never holds up a macOS logout, even while the question is open', async () => {
    const guard = openQuestion();
    expect(guard.allows()).toBe(false);
    await settled();
    guard.systemShutdown();
    expect(guard.allows()).toBe(true);
    await settled();
    expect(workspace.shutdownNow).toHaveBeenCalledOnce();
    expect(workspace.shutdown).not.toHaveBeenCalled();
    expect(options.onKeepOpen).not.toHaveBeenCalled();
  });

  it('takes a signal as the answer to an open question and still stops everything', async () => {
    const guard = openQuestion();
    guard.allows();
    await settled();
    guard.skipQuestion();
    expect(guard.allows()).toBe(false);
    await settled();
    expect(workspace.shutdown).toHaveBeenCalledOnce();
    expect(options.quit).toHaveBeenCalledOnce();
  });

  it('asks again after a logout that was cancelled', async () => {
    const guard = new QuitGuard({ ...options, logoutWindow: 5 });
    guard.systemShutdown();
    await settled();
    expect(guard.allows()).toBe(false);
    await settled();
    expect(options.ask).toHaveBeenCalledOnce();
  });

  it('quits even when stopping fails', async () => {
    workspace.shutdown = vi.fn(async () => {
      throw new Error('disk full');
    });
    const guard = new QuitGuard(options);
    guard.allows();
    await settled();
    expect(options.log).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(options.quit).toHaveBeenCalledOnce();
  });
});
