import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { alive, freePort, posix, script, serverScript, textOf, until, WorkspaceFixture } from '../../helpers/workspace.js';

let fixture;
let workspace;
let projectId;
let dir;

const configure = (input) => workspace.configurations.createConfiguration(projectId, { name: 'app', ...input });
const start = (configuration, options = {}) => workspace.processes.startExecution({ configurationId: configuration.id, ...options });
const ended = (id) => until(() => {
  const execution = workspace.processes.getExecution(id);
  return execution.stoppedAt && execution;
}, { label: 'the process to end' });
const running = (id) => until(() => {
  const execution = workspace.processes.getExecution(id);
  return execution.state === 'running' && execution;
}, { label: 'the process to run' });

beforeEach(() => {
  fixture = new WorkspaceFixture();
  workspace = fixture.workspace();
  dir = fixture.project('my app', { 'package.json': { name: 'app', scripts: { dev: 'node server.js', test: 'node --test' } }, 'docs/readme.md': 'x' });
  projectId = workspace.projects.registerProject({ path: dir }).id;
});

afterEach(() => fixture.dispose());

describe('projects', () => {
  it('discovers, registers, persists and removes a project without touching its files', async () => {
    const found = workspace.projects.discoverProject(dir);
    expect(found.suggestions.map((entry) => entry.name)).toEqual(expect.arrayContaining(['dev', 'test']));
    expect(() => workspace.projects.registerProject({ path: dir })).toThrow(/already/i);
    workspace.projects.updateProject(projectId, { isFavorite: true, tags: ['Web'] });
    await fixture.close(workspace);
    workspace = fixture.workspace();
    await workspace.start({ monitorDocker: false });
    expect(workspace.projects.getProject(projectId)).toMatchObject({ isFavorite: true, tags: ['Web'], availabilityStatus: 'available' });
    const { token, consequences } = await workspace.router.prepare('projects.remove', { id: projectId });
    expect(consequences[0]).toContain('not touched');
    await workspace.router.invoke('projects.remove', { id: projectId }, token);
    expect(workspace.projects.listProjects()).toEqual([]);
    expect(existsSync(path.join(dir, 'package.json'))).toBe(true);
  });

  it('deletes secrets together with the project', async () => {
    await configure({ ...script(''), environmentVariables: [{ name: 'TOKEN', value: 'topsecretvalue', secret: true }] });
    expect(workspace.db.all('SELECT * FROM secrets')).toHaveLength(1);
    const { token } = await workspace.router.prepare('projects.remove', { id: projectId });
    await workspace.router.invoke('projects.remove', { id: projectId }, token);
    expect(workspace.db.all('SELECT * FROM secrets')).toEqual([]);
  });
});

describe('executions', () => {
  it('runs a command, streams both outputs and records the exit code', async () => {
    const execution = await start(await configure(script("console.log('out'); console.error('err'); console.log(process.cwd())")));
    const result = await ended(execution.id);
    expect(result).toMatchObject({ state: 'exited', exitCode: 0, terminationReason: 'completed' });
    const lines = workspace.processes.getExecutionLogs(execution.id);
    expect(lines.find((line) => line.text === 'err').stream).toBe('stderr');
    expect(textOf(workspace, execution.id)).toContain(dir);
  });

  it('reports failures with the reason', async () => {
    const failed = await ended((await start(await configure(script("console.error('Error: broken'); process.exit(7)")))).id);
    expect(failed).toMatchObject({ state: 'failed', exitCode: 7, error: { code: 'unexpected-termination' } });
    expect(failed.error.diagnostics).toContain('Error: broken');
    const missing = await ended((await start(await configure({ executable: 'no-such-program-xyz' }))).id);
    expect(missing).toMatchObject({ state: 'failed', error: { code: 'executable-not-found' } });
    expect(workspace.notifications.list().map((entry) => entry.type)).toContain('process.failed');
  });

  it('passes arguments untouched, without a shell', async () => {
    const args = ['a b', '$HOME', '"quoted"', '; echo injected', '*'];
    const execution = await start(await configure({ executable: process.execPath, arguments: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args] }));
    await ended(execution.id);
    expect(textOf(workspace, execution.id)).toContain(JSON.stringify(args));
  });

  it('refuses a second instance unless it is allowed', async () => {
    const configuration = await configure(script('setInterval(()=>{},1000)'));
    const results = await Promise.allSettled([start(configuration), start(configuration)]);
    expect(results.map((entry) => entry.status).sort()).toEqual(['fulfilled', 'rejected']);
    const changed = await workspace.configurations.updateConfiguration(configuration.id, { allowMultipleInstances: true });
    await start(changed);
    expect(workspace.processes.listExecutions({ activeOnly: true })).toHaveLength(2);
  });

  it.skipIf(!posix)('stops a whole process tree, by force when it ignores the signal', async () => {
    const child = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)";
    const configuration = await configure({ ...script(`process.on('SIGTERM',()=>{});const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}]);console.log('child '+c.pid);setInterval(()=>{},1000)`), shutdownTimeout: 300 });
    const { id } = await start(configuration);
    const childPid = Number(await until(() => /child (\d+)/.exec(textOf(workspace, id))?.[1]));
    const { pid } = await running(id);
    const stopped = await workspace.processes.stopExecution(id);
    expect(stopped).toMatchObject({ state: 'stopped', forced: true });
    expect([alive(pid), alive(childPid)]).toEqual([false, false]);
  });

  it('restarts after a failure, with a limit', async () => {
    const configuration = await configure({ ...script('process.exit(1)'), restartPolicy: { mode: 'on-failure', maxRestarts: 2, delay: 10 } });
    await start(configuration);
    await until(() => workspace.processes.listExecutions().length === 3 && workspace.processes.listExecutions()[0].state === 'failed');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(workspace.processes.listExecutions()).toHaveLength(3);
    expect(textOf(workspace, workspace.processes.listExecutions()[0].id)).toContain('Not restarted again');
  });

  it('runs the steps before and after, and stops when one fails', async () => {
    const step = (code) => ({ executable: process.execPath, arguments: ['-e', code] });
    const good = await start(await configure({ ...script("setTimeout(()=>{},800)"), preRunCommands: [step("console.log('before')")], postRunCommands: [step("console.log('after')")] }));
    await until(() => textOf(workspace, good.id).includes('after'));
    expect(textOf(workspace, good.id)).toMatch(/before[\s\S]*after/);
    const bad = await ended((await start(await configure({ ...script("console.log('main')"), preRunCommands: [step('process.exit(2)')] }))).id);
    expect(bad.error.code).toBe('pre-run-failed');
    expect(textOf(workspace, bad.id)).not.toMatch(/^main$/m);
  });

  it('sends input to a process', async () => {
    const { id } = await start(await configure(script("process.stdin.once('data',(d)=>{console.log('got '+d);process.exit()})")));
    await running(id);
    workspace.processes.writeInput(id, 'hello\n');
    await ended(id);
    expect(textOf(workspace, id)).toContain('got hello');
  });

  it('cancels a start that is still running its first step', async () => {
    const { id } = await start(await configure({ ...script("console.log('main')"), preRunCommands: [{ executable: process.execPath, arguments: ['-e', 'setTimeout(()=>{},20000)'] }] }));
    await until(() => textOf(workspace, id).includes('Before start'));
    await workspace.processes.stopExecution(id);
    expect((await ended(id)).state).toBe('stopped');
    expect(textOf(workspace, id)).not.toMatch(/^main$/m);
  });
});

describe('ports and readiness', () => {
  it('waits for the port, reports who owns it, and frees it', async () => {
    const port = await freePort();
    const configuration = await configure({ ...serverScript(port), expectedPorts: [port] });
    const { id } = await start(configuration);
    expect(await workspace.processes.waitFor(id, 'ready')).toMatchObject({ ok: true });
    const owned = await workspace.monitoring.inspectPort(port);
    expect(owned.listeners[0]).toMatchObject({ port, managed: true, executionId: id });
    const other = await configure({ ...serverScript(port), name: 'other', expectedPorts: [port] });
    await expect(start(other)).rejects.toMatchObject({ code: 'port-occupied', data: { conflicts: [{ port }] } });
    await workspace.processes.stopExecution(id);
    await until(async () => !(await workspace.monitoring.inspectPort(port)).listeners.length);
  });

  it('never ends an unrelated process, and reports the conflict', async () => {
    const server = http.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const configuration = await configure({ ...serverScript(port), expectedPorts: [port] });
    await expect(start(configuration)).rejects.toMatchObject({ code: 'port-occupied' });
    expect(server.listening).toBe(true);
    expect(workspace.notifications.list()[0].type).toBe('port.conflict');
    await expect(workspace.router.prepare('monitoring.releasePort', { port, pid: process.pid })).rejects.toMatchObject({ code: 'protected-process' });
    await new Promise((resolve) => server.close(resolve));
  });

  it('keeps a process that is not ready in time and says so', async () => {
    const port = await freePort();
    const configuration = await configure({ ...script('setInterval(()=>{},1000)'), expectedPorts: [port], startupTimeout: 500 });
    const { id } = await start(configuration);
    expect(await workspace.processes.waitFor(id, 'ready')).toMatchObject({ ok: false, status: 'timeout' });
    expect(workspace.processes.getExecution(id)).toMatchObject({ state: 'running', readiness: 'timeout' });
    expect(workspace.projectView.get(projectId).state).toBe('partial');
  });
});

describe('secrets', () => {
  it('never stores, shows or logs a secret, but passes it to the process', async () => {
    const secret = 'sup3r-s3cret-value';
    const configuration = await configure({ ...script("console.log('len '+process.env.API_TOKEN.length+' '+process.env.API_TOKEN); process.stdout.write('sup3r-s3c');setTimeout(()=>console.log('ret-value'),50)"), environmentVariables: [{ name: 'API_TOKEN', value: secret, secret: true }] });
    expect(JSON.stringify(configuration)).not.toContain(secret);
    const { id } = await start(configuration);
    await ended(id);
    expect(textOf(workspace, id)).toContain(`len ${secret.length}`);
    expect(textOf(workspace, id)).not.toContain(secret);
    expect(await workspace.router.invoke('configurations.reveal', { id: configuration.id, name: 'API_TOKEN' })).toBe(secret);
    await fixture.close(workspace);
    const files = [path.join(fixture.root, 'data', 'workspace', 'workspace.db'), path.join(fixture.root, 'data', 'workspace', 'logs', `${id}.log`)].filter((file) => existsSync(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(readFileSync(file, 'latin1')).not.toContain(secret);
  });
});

describe('restarting the application', () => {
  it('stops what it must and keeps history and logs', async () => {
    const { id } = await start(await configure(script("console.log('remember me');setInterval(()=>{},1000)")));
    const { pid } = await running(id);
    await until(() => textOf(workspace, id).includes('remember me'));
    await fixture.close(workspace);
    expect(alive(pid)).toBe(false);
    workspace = fixture.workspace();
    await workspace.start({ monitorDocker: false });
    expect(workspace.processes.getExecution(id)).toMatchObject({ state: 'stopped', terminationReason: 'application-exit' });
    expect(textOf(workspace, id)).toContain('remember me');
  });

  it('keeps a process that should keep running, finds it again and stops it', async () => {
    const { id } = await start(await configure({ ...script("let n=0;setInterval(()=>console.log('tick '+(n+=1)),50)"), shutdownPolicy: 'keep' }));
    const { pid } = await running(id);
    await until(() => textOf(workspace, id).includes('tick 2'));
    expect(await fixture.close(workspace)).toMatchObject({ kept: 1 });
    expect(alive(pid)).toBe(true);
    workspace = fixture.workspace();
    await workspace.start({ monitorDocker: false });
    expect(workspace.processes.getExecution(id)).toMatchObject({ state: 'running', pid, keepsRunning: true });
    const before = textOf(workspace, id).length;
    await until(() => textOf(workspace, id).length > before);
    await workspace.processes.stopExecution(id);
    expect(alive(pid)).toBe(false);
  });

  it('never claims a recycled process id', async () => {
    const { id } = await start(await configure(script('setInterval(()=>{},1000)')));
    await running(id);
    await workspace.processes.stopExecution(id);
    workspace.db.update('executions', id, { status: 'running', stopped_at: null, pid: process.pid, process_identity: JSON.stringify({ startedAt: 1000 }) });
    const second = fixture.workspace();
    await second.start({ monitorDocker: false });
    expect(second.processes.getExecution(id)).toMatchObject({ state: 'unknown', terminationReason: 'ended-unobserved' });
  });
});

describe('monitoring and logs', () => {
  it('measures the process tree and the system', async () => {
    const { id } = await start(await configure(script('setInterval(()=>{},1000)')));
    await running(id);
    const [metrics] = await workspace.monitoring.getProcessMetrics();
    expect(metrics.executionId).toBe(id);
    expect(metrics.memory).toBeGreaterThan(1_000_000);
    const system = await workspace.router.invoke('monitoring.system', {});
    expect(system.memory.total).toBeGreaterThan(system.memory.used);
    expect(system.disk.total).toBeGreaterThan(0);
  });

  it('follows a log in batches and exports it', async () => {
    const batches = [];
    workspace.logCenter.onLines((batch) => batches.push(batch));
    const { id } = await start(await configure(script("setTimeout(()=>{for(let i=0;i<500;i++)console.log('line '+i)},400);setTimeout(()=>{},900)")));
    const { followId } = await workspace.router.invoke('logs.follow', { kind: 'execution', id });
    await ended(id);
    await until(() => batches.some((batch) => batch.lines.some((line) => line.text === 'line 499')));
    expect(batches.length).toBeLessThan(30);
    expect(workspace.logCenter.unfollow(followId)).toBe(true);
    await workspace.router.invoke('logs.export', { kind: 'execution', id, name: 'my app' });
    expect(fixture.saved.at(-1)).toMatchObject({ name: 'my-app.log' });
    expect(fixture.saved.at(-1).text).toContain('line 499');
  });
});
