import pty from 'node-pty';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { alive, posix, script, textOf, until, WorkspaceFixture } from '../../helpers/workspace.js';

let fixture;
let workspace;
let output;

const open = (options = {}) => {
  const session = workspace.terminals.createSession({ cwd: fixture.root, ...options });
  const { data } = workspace.terminals.attach(session.id);
  output.set(session.id, data);
  return session;
};
const shows = (id, text, options) => until(() => output.get(id).includes(text), { label: text, ...options });
const ready = async (id) => {
  workspace.terminals.writeInput(id, posix ? 'echo rea""dy\r' : 'echo rea^dy\r');
  await shows(id, 'ready');
};

beforeEach(() => {
  output = new Map();
  fixture = new WorkspaceFixture();
  fixture.pty = pty;
  fixture.env = { ...process.env, HOME: fixture.root, ZDOTDIR: fixture.root, PS1: '$ ' };
  workspace = fixture.workspace();
  if (posix) workspace.settings.update('terminal', { shell: '/bin/sh', shellArguments: [] });
  workspace.terminals.onOutput(({ id, data }) => {
    output.set(id, (output.get(id) ?? '') + data);
    workspace.terminals.acknowledge(id, data.length);
  });
});

afterEach(() => fixture.dispose());

describe.skipIf(!posix)('terminal sessions', () => {
  it('opens in the project folder, runs commands and resizes', async () => {
    const dir = fixture.project('term app', { 'a.txt': 'x' });
    const project = workspace.projects.registerProject({ path: dir });
    const session = open({ project, cwd: null });
    await ready(session.id);
    workspace.terminals.writeInput(session.id, 'pwd; ls\r');
    await shows(session.id, 'a.txt');
    expect(output.get(session.id)).toContain(dir);
    workspace.terminals.resizeSession(session.id, 132, 41);
    workspace.terminals.writeInput(session.id, 'stty size\r');
    await shows(session.id, '41 132');
  });

  it('keeps sessions apart and knows which one is busy', async () => {
    const [first, second] = [open(), open()];
    await Promise.all([ready(first.id), ready(second.id)]);
    workspace.terminals.writeInput(first.id, 'echo on""ly-first; sleep 30\r');
    await shows(first.id, 'only-first');
    expect(output.get(second.id)).not.toContain('only-first');
    await until(() => workspace.terminals.getSessionStatus(first.id).busy);
    expect(workspace.terminals.getSessionStatus(second.id).busy).toBe(false);
  });

  it('delivers Ctrl+C', async () => {
    const session = open();
    await ready(session.id);
    workspace.terminals.writeInput(session.id, 'sleep 30\r');
    await until(() => workspace.terminals.getSessionStatus(session.id).busy);
    workspace.terminals.writeInput(session.id, '\u0003');
    await until(() => !workspace.terminals.getSessionStatus(session.id).busy);
  });

  it('ends the programs of a closed terminal', async () => {
    const session = open();
    await ready(session.id);
    workspace.terminals.writeInput(session.id, 'sleep 47 & echo pid=$!\r');
    const pid = Number(await until(() => /pid=(\d+)/.exec(output.get(session.id))?.[1]));
    expect(await workspace.terminals.closeSession(session.id)).toMatchObject({ closed: true });
    expect([alive(session.pid), alive(pid)]).toEqual([false, false]);
    expect(() => workspace.terminals.writeInput(session.id, 'x')).toThrow(/closed/);
  });

  it('keeps output while detached and replays it', async () => {
    const session = open();
    await ready(session.id);
    workspace.terminals.detach(session.id);
    workspace.terminals.writeInput(session.id, 'echo hid""den\r');
    await until(() => workspace.terminals.transcript(session.id).includes('hidden'));
    expect(output.get(session.id)).not.toContain('hidden');
    expect(workspace.terminals.attach(session.id).data).toContain('hidden');
  });

  it('pauses a flood until it is read, and loses nothing after that', async () => {
    const quiet = fixture.workspace({ dataDir: `${fixture.root}/second` });
    quiet.settings.update('terminal', { shell: '/bin/sh', shellArguments: [] });
    const session = quiet.terminals.createSession({ cwd: fixture.root });
    quiet.terminals.attach(session.id);
    let received = 0;
    quiet.terminals.onOutput(({ data }) => (received += data.length));
    quiet.terminals.writeInput(session.id, 'yes 0123456789012345678901234567890123456789 | head -c 6000000; echo DO""NE\r');
    await until(() => received > 1_048_576);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const paused = received;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(received).toBe(paused);
    expect(paused).toBeLessThan(4_000_000);
    quiet.terminals.onOutput(({ data }) => quiet.terminals.acknowledge(session.id, data.length));
    quiet.terminals.acknowledge(session.id, received);
    await until(() => quiet.terminals.transcript(session.id).includes('DONE'));
    expect(received).toBeGreaterThan(6_000_000);
  });

  it('offers previous sessions after a restart', async () => {
    const session = open({ name: 'mine' });
    await ready(session.id);
    await workspace.terminals.shutdown();
    workspace.db.run("UPDATE terminal_sessions SET status = 'active' WHERE id = ?", [session.id]);
    expect(fixture.workspace().terminals.previousSessions()).toMatchObject([{ name: 'mine', workingDirectory: fixture.root }]);
  });

  it('runs an interactive configuration in a terminal that is also logged', async () => {
    const project = workspace.projects.registerProject({ path: fixture.project('tty', {}) });
    const configuration = await workspace.configurations.createConfiguration(project.id, { name: 'ask', ...script("console.log('tty '+process.stdout.isTTY);process.stdin.once('data',(d)=>{console.log('answer '+d);process.exit(3)})"), startupMode: 'interactive' });
    const { id } = await workspace.processes.startExecution({ configurationId: configuration.id });
    await until(() => textOf(workspace, id).includes('tty true'));
    const { terminalSessionId } = workspace.processes.getExecution(id);
    expect(await workspace.terminals.closeSession(terminalSessionId)).toMatchObject({ closed: false, detached: true });
    workspace.terminals.writeInput(terminalSessionId, 'yes\r');
    expect(await workspace.processes.waitFor(id, 'completed')).toMatchObject({ ok: false });
    expect(workspace.processes.getExecution(id)).toMatchObject({ state: 'failed', exitCode: 3 });
    expect(textOf(workspace, id)).toContain('answer yes');
  });

  it('explains a missing shell or folder', () => {
    expect(() => workspace.terminals.createSession({ shell: '/nope/sh' })).toThrow(/not found/);
    expect(() => workspace.terminals.createSession({ cwd: '/nope' })).toThrow(/does not exist/);
  });
});

it('reports that terminals are unavailable when the component is missing', () => {
  expect(() => fixture.workspace({ pty: null, dataDir: `${fixture.root}/none` }).terminals.createSession({})).toThrow(/not available/);
});
