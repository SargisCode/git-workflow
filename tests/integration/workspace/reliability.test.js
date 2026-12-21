import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateHealth } from '../../../src/workspace/run/health.js';
import { installFakeDocker } from '../../helpers/fake-docker.js';
import { alive, freePort, posix, script, serverScript, textOf, until, WorkspaceFixture } from '../../helpers/workspace.js';

const NAP = 'setInterval(()=>{},1000)';
const SECRET_URL = 'postgres://user:hunter22@host/db';

let fixture;
let workspace;
let project;
let marker;

const marked = (code) => ({ ...script(code), arguments: ['-e', code, marker] });
const copies = () => execFileSync('ps', ['-axo', 'stat=,command='], { encoding: 'utf8' }).split('\n').filter((line) => line.includes(marker) && !line.startsWith('Z')).length;
const configure = (name, input) => workspace.configurations.createConfiguration(project.id, { name, ...input });
const start = (configuration) => workspace.processes.startExecution({ configurationId: configuration.id });
const get = (id) => workspace.processes.getExecution(id);
const reached = (id, state) => until(() => get(id).state === state && get(id), { label: state });
const run = (id, configuration) => ({ id, name: id, type: 'run', referenceId: configuration.id });
const create = (components, dependencies = [], extra = {}) => workspace.orchestration.createEnvironment({ name: 'shop', components, dependencies, ...extra });
const begin = async (environment) => {
  workspace.orchestration.startEnvironment(environment.id);
  return workspace.orchestration.settled(environment.id);
};
const states = (status) => Object.fromEntries(status.components.map((entry) => [entry.name, entry.state]));
const reopen = async () => {
  const result = await fixture.close(workspace);
  workspace = fixture.workspace();
  await workspace.start({ monitorDocker: false });
  return result;
};

beforeEach(() => {
  marker = `marker-${randomUUID()}`;
  fixture = new WorkspaceFixture();
  workspace = fixture.workspace();
  project = workspace.projects.registerProject({ path: fixture.project('shop', { 'compose.yml': 'services:\n  db:\n    image: postgres:17\n' }) });
});

afterEach(() => fixture.dispose());

describe.skipIf(!posix)('processes', () => {
  it('leaves nothing behind when it closes during a start', async () => {
    for (let count = 0; count < 3; count += 1) await start(await configure(`nap ${count}`, marked(NAP)));
    await fixture.close(workspace);
    expect(copies()).toBe(0);
  });

  it('does not begin a start that was still checking its port when it closed', async () => {
    const pending = start(await configure('late', { ...marked(NAP), expectedPorts: [await freePort()] }));
    const closing = fixture.close(workspace);
    await expect(pending).rejects.toMatchObject({ code: 'application-closing' });
    await closing;
    expect(copies()).toBe(0);
  });

  it('finds a kept process again even when it closed right after starting it', async () => {
    const { id } = await start(await configure('kept', { ...marked(NAP), shutdownPolicy: 'keep' }));
    await until(copies);
    expect(await reopen()).toMatchObject({ kept: 1 });
    expect(get(id).state).toBe('running');
    await workspace.processes.stopExecution(id);
    expect(copies()).toBe(0);
  });

  it('keeps a process that was still waiting for its port when it closed', async () => {
    const { id } = await start(await configure('kept', { ...marked(NAP), shutdownPolicy: 'keep', expectedPorts: [await freePort()] }));
    await until(() => get(id).readiness === 'started');
    expect(await reopen()).toMatchObject({ kept: 1 });
    expect(get(id).state).toBe('running');
    expect(copies()).toBeGreaterThan(0);
    await workspace.processes.stopExecution(id);
    expect(copies()).toBe(0);
  });

  it('keeps the old log of a quiet process that still runs', async () => {
    const { id } = await start(await configure('kept', { ...marked("console.log('hello');setInterval(()=>{},1000)"), shutdownPolicy: 'keep' }));
    await until(() => /^hello$/m.test(textOf(workspace, id)));
    const log = path.join(workspace.dataDir, 'logs', `${id}.log`);
    utimesSync(log, 1, 1);
    await reopen();
    expect(existsSync(log)).toBe(true);
    await workspace.processes.stopExecution(id);
  });

  it('checks the health of a process it finds again', async () => {
    const configuration = await configure('kept', { ...marked(NAP), shutdownPolicy: 'keep' });
    const { id } = await start(configuration);
    await reached(id, 'running');
    await workspace.configurations.updateConfiguration(configuration.id, { expectedPorts: [await freePort()] });
    await reopen();
    await until(() => get(id).readiness === 'unhealthy');
    await workspace.processes.stopExecution(id);
  });

  it('never signals or claims to have stopped a process it cannot confirm', async () => {
    const { id } = await start(await configure('kept', { ...marked(NAP), shutdownPolicy: 'keep' }));
    const { pid } = await reached(id, 'running');
    await reopen();
    const { platform } = workspace;
    const read = platform.processes.bind(platform);
    platform.processes = async () => new Map([...(await read())].map(([key, entry]) => [key, { ...entry, startedAt: entry.startedAt + 60_000 }]));
    expect((await workspace.processes.metrics())[0].processes).toEqual([]);
    await expect(workspace.processes.stopExecution(id)).rejects.toMatchObject({ code: 'identity-unverified' });
    expect(alive(pid)).toBe(true);
    platform.processes = read;
    await workspace.processes.terminateExecution(id);
    expect(alive(pid)).toBe(false);
  });

  it('stops its own child even when the clock was corrected', async () => {
    const { id } = await start(await configure('own', marked(NAP)));
    const { pid } = await reached(id, 'running');
    const { platform } = workspace;
    const read = platform.processes.bind(platform);
    platform.processes = async () => new Map([...(await read())].map(([key, entry]) => [key, { ...entry, startedAt: entry.startedAt + 60_000 }]));
    await workspace.processes.stopExecution(id);
    expect(alive(pid)).toBe(false);
  });

  it('starts a one-time command again only once', async () => {
    const { id } = await workspace.processes.startOnce({ project, executable: process.execPath, args: ['-e', NAP, marker] });
    await reached(id, 'running');
    const [first, second] = await Promise.all([workspace.processes.restartExecution(id), workspace.processes.restartExecution(id)]);
    expect(first.id).toBe(second.id);
    await reached(first.id, 'running');
    await expect(workspace.processes.restartExecution(id)).rejects.toMatchObject({ code: 'already-running' });
    expect(copies()).toBe(1);
  });
});

describe.skipIf(!posix)('closing and adopting', () => {
  const stubborn = "process.on('SIGTERM',()=>{});console.log('up');setInterval(()=>{},1000)";
  const step = () => ({ executable: process.execPath, arguments: ['-e', NAP, marker] });

  it.each([
    ['while a process is being spawned', async () => start(await configure('api', marked(NAP)))],
    ['during a command before the start', async () => {
      await start(await configure('api', { ...script(NAP), preRunCommands: [step()] }));
      await until(copies);
    }],
    ['during a command after the start', async () => {
      await start(await configure('api', { ...script(NAP), postRunCommands: [step()] }));
      await until(copies);
    }],
    ['during a task', async () => {
      workspace.jobs.start({ label: 'pull', kind: 'pull', steps: [{ executable: process.execPath, args: ['-e', NAP, marker], cwd: fixture.root, env: process.env }] });
      await until(copies);
    }],
  ])('asks everything to quit when it closes at once %s', async (_name, prepare) => {
    await prepare();
    workspace.shutdownNow();
    fixture.open = fixture.open.filter((entry) => entry !== workspace);
    await until(() => copies() === 0);
  });

  it('finishes a stop that was already asked for, even for a process that is kept', async () => {
    const { id } = await start(await configure('kept', { ...marked(stubborn), shutdownPolicy: 'keep', shutdownTimeout: 1000 }));
    await until(() => /^up$/m.test(textOf(workspace, id)));
    const stopping = workspace.processes.stopExecution(id);
    expect(await reopen()).toMatchObject({ kept: 0 });
    await stopping;
    expect(copies()).toBe(0);
    expect(get(id).state).toBe('stopped');
  });

  it('finds a kept process again although the first process listing failed', async () => {
    const { platform } = workspace;
    const read = platform.processes.bind(platform);
    let failures = 0;
    platform.processes = async () => {
      if (failures === 0) {
        failures += 1;
        throw new Error('ps failed');
      }
      return read();
    };
    const { id } = await start(await configure('kept', { ...marked(NAP), shutdownPolicy: 'keep' }));
    await reached(id, 'running');
    expect(failures).toBe(1);
    await reopen();
    expect(get(id).state).toBe('running');
    await workspace.processes.stopExecution(id);
  });

  it('does not claim to have stopped a kept process that replaced its program', async () => {
    const { id } = await start(await configure('kept', { ...marked(NAP), shutdownPolicy: 'keep' }));
    const { pid } = await reached(id, 'running');
    await reopen();
    const { platform } = workspace;
    const read = platform.processes.bind(platform);
    platform.processes = async () => new Map([...(await read())].map(([key, entry]) => [key, { ...entry, command: 'other', startedAt: entry.startedAt + 60_000 }]));
    await expect(workspace.processes.stopExecution(id)).rejects.toMatchObject({ code: 'identity-unverified' });
    expect(alive(pid)).toBe(true);
    platform.processes = read;
    await workspace.processes.terminateExecution(id);
  });

  it.each([
    ['unhealthy', 1],
    ['ready', 0],
  ])('repeats a command health check for a process it finds again: %s', async (readiness, code) => {
    const configuration = await configure('kept', { ...marked(NAP), shutdownPolicy: 'keep' });
    const { id } = await start(configuration);
    await reached(id, 'running');
    await workspace.configurations.updateConfiguration(configuration.id, { environmentVariables: [{ name: 'CODE', value: String(code) }], healthCheck: { type: 'command', executable: process.execPath, arguments: ['-e', 'process.exit(Number(process.env.CODE ?? 7))'], timeout: 5000 } });
    await reopen();
    await until(() => get(id).readiness === readiness);
    await workspace.processes.stopExecution(id);
  });
});

describe('health checks', () => {
  it('refuses an address that cannot be read, and never throws on one', async () => {
    const check = { type: 'http', url: 'http://localhost:300O/health', timeout: 500 };
    await expect(configure('api', { ...script(NAP), healthCheck: check })).rejects.toThrow(/not valid/);
    expect(await evaluateHealth(check)).toMatchObject({ healthy: false });
  });
});

describe('environments', () => {
  it('gives a process its environment’s variables again after the app was restarted', async () => {
    const show = await configure('show', { ...script("console.log('DB='+process.env.DB);setInterval(()=>{},1000)"), environmentVariables: [{ name: 'DB', value: 'from-configuration' }] });
    const environment = await create([run('show', show)], [], { variables: [{ name: 'DB', value: 'from-environment' }] });
    const { executionId } = (await begin(environment)).components[0];
    await until(() => /^DB=from-environment$/m.test(textOf(workspace, executionId)));
    await reopen();
    const again = await workspace.processes.restartExecution(executionId);
    expect(await until(() => /^DB=.*$/m.exec(textOf(workspace, again.id))?.[0])).toBe('DB=from-environment');
    await workspace.processes.stopExecution(again.id);
    await workspace.orchestration.updateEnvironment(environment.id, { name: 'shop', components: [run('other', show)], dependencies: [] });
    await reopen();
    await expect(workspace.processes.restartExecution(again.id)).rejects.toMatchObject({ code: 'cannot-restart' });
  });

  it('notices a component that ends while others are still starting', async () => {
    const port = await freePort();
    const brief = await configure('brief', script('setTimeout(()=>process.exit(3),500)'));
    const slow = await configure('slow', { ...script(`setTimeout(()=>{${serverScript(port).arguments[1]}},1500)`), expectedPorts: [port] });
    const status = await begin(await create([run('brief', brief), run('slow', slow)]));
    expect(states(status)).toEqual({ brief: 'failed', slow: 'ready' });
    expect(status.state).toBe('partial');
  });

  it('never stops what was already running when a start fails', async () => {
    const mine = await configure('mine', script(NAP));
    const { id } = await start(mine);
    await reached(id, 'running');
    const bad = await configure('bad', { ...script('process.exit(1)'), type: 'task' });
    await begin(await create([run('mine', mine), run('bad', bad)], [], { startupPolicy: { onFailure: 'stop-started', timeout: 5000 } }));
    expect(get(id).state).toBe('running');
  });

  it('does not start a crashed service again after its environment was stopped', async () => {
    const crash = await configure('crash', { ...script('setTimeout(()=>process.exit(1),300)'), restartPolicy: { mode: 'on-failure', maxRestarts: 5, delay: 600 } });
    const environment = await create([run('crash', crash)]);
    const { executionId } = (await begin(environment)).components[0];
    await until(() => get(executionId).nextRestartAt);
    await workspace.orchestration.stopEnvironment(environment.id);
    expect(get(executionId).nextRestartAt).toBeNull();
    const count = workspace.processes.listExecutions().length;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(workspace.processes.listExecutions()).toHaveLength(count);
  });

  it('refuses to repeat a process whose environment was deleted', async () => {
    const show = await configure('show', script(NAP));
    const environment = await create([run('show', show)], [], { variables: [{ name: 'DB', value: 'from-environment' }] });
    const { executionId } = (await begin(environment)).components[0];
    await workspace.orchestration.stopEnvironment(environment.id);
    workspace.orchestration.removeEnvironment(environment.id);
    await reopen();
    await expect(workspace.processes.restartExecution(executionId)).rejects.toMatchObject({ code: 'cannot-restart' });
  });

  it.skipIf(!posix).each([
    ['accepts a Compose service that finished its work', 0, 'ready'],
    ['notices a Compose service that failed', 1, 'failed'],
  ])('%s while others were starting', async (_name, code, state) => {
    const labels = (service) => ({ Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': service } });
    const docker = installFakeDocker(fixture.root, { containers: [{ name: 'shop-db-1', Config: { Image: 'postgres:17', Env: [], ...labels('db') } }, { name: 'shop-migrate-1', State: { ExitCode: code }, Config: { Image: 'migrate', Env: [], ...labels('migrate') } }] });
    workspace.settings.update('docker', { executable: docker.executable });
    const [compose] = workspace.compose.discoverComposeProjects(project.id);
    const port = await freePort();
    const slow = await configure('slow', { ...script(`setTimeout(()=>{${serverScript(port).arguments[1]}},4000)`), expectedPorts: [port] });
    const environment = await create([{ id: 'db', name: 'db', type: 'compose', referenceId: compose.id }, run('slow', slow)]);
    workspace.orchestration.startEnvironment(environment.id);
    await until(() => states(workspace.orchestration.getEnvironmentStatus(environment.id)).db === 'ready', { timeout: 15_000 });
    docker.stop('shop-migrate-1');
    workspace.events.publish('container.stopped', { source: { kind: 'container', id: 'x', name: 'shop-migrate-1' }, severity: 'info', message: 'ended', payload: { containerId: 'x', composeProject: 'shop' } });
    expect(states(await workspace.orchestration.settled(environment.id))).toEqual({ db: state, slow: 'ready' });
  }, 30_000);

  it.skipIf(!posix)('replaces an unready component on retry instead of adding a copy', async () => {
    workspace.settings.update('processes', { startupTimeout: 1000 });
    const command = { executable: process.execPath, arguments: ['-e', NAP, marker], workingDirectory: '', projectId: project.id, expectedPorts: [await freePort()] };
    const environment = await create([{ id: 'worker', name: 'worker', type: 'command', overrides: { command } }]);
    expect(states(await begin(environment))).toEqual({ worker: 'timeout' });
    workspace.orchestration.retryFailed(environment.id);
    await workspace.orchestration.settled(environment.id);
    expect(copies()).toBe(1);
    await workspace.orchestration.stopEnvironment(environment.id);
    expect(copies()).toBe(0);
  });

  it('accepts a service that became ready after its timeout', async () => {
    workspace.settings.update('processes', { startupTimeout: 1000 });
    const port = await freePort();
    const slow = await configure('slow', { ...script(`setTimeout(()=>{${serverScript(port).arguments[1]}},2000)`), expectedPorts: [port], startupTimeout: 1000 });
    const { id } = await start(slow);
    await until(() => get(id).readiness === 'timeout');
    await until(() => get(id).readiness === 'ready', { timeout: 30_000 });
    expect(states(await begin(await create([run('slow', slow)])))).toEqual({ slow: 'ready' });
  }, 45_000);
});

describe('secrets', () => {
  it('keeps passwords out of names, events and notifications', async () => {
    const invoke = (id, args) => workspace.router.invoke(id, args);
    const { id } = await invoke('executions.run', { projectId: project.id, line: `"${process.execPath}" -e "process.exit(1)" ${SECRET_URL}` });
    await until(() => get(id).state === 'failed');
    expect(JSON.stringify([workspace.db.all('SELECT * FROM executions'), workspace.activity.list({ limit: 100 }), workspace.notifications.list({ limit: 100 }), fixture.saved])).not.toContain('hunter22');
  });

  it('hides credentials inside a value until they are asked for', async () => {
    const configuration = await configure('api', { ...script(NAP), environmentVariables: [{ name: 'MAIN_DB', value: SECRET_URL }] });
    expect(JSON.stringify(workspace.configurations.getConfiguration(configuration.id))).not.toContain('hunter22');
    await workspace.configurations.updateConfiguration(configuration.id, { environmentVariables: [{ name: 'MAIN_DB', value: null }] });
    expect(await workspace.router.invoke('configurations.reveal', { id: configuration.id, name: 'MAIN_DB' })).toBe(SECRET_URL);
  });

  it.skipIf(!posix)('hides passwords in the resolved Compose configuration', async () => {
    const docker = installFakeDocker(fixture.root, { containers: [] });
    workspace.settings.update('docker', { executable: docker.executable });
    docker.configure('services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD: plain-one\n      API_TOKEN: ${API_TOKEN}\n      DB_SECRET: ${DB_SECRET:-plain-two}\n      PRIVATE_KEY: |\n        plain-three\n        plain-four\n  web:\n    environment:\n      - SESSION_SECRET=plain-five\n      - MODE=dev\n');
    const [compose] = workspace.compose.discoverComposeProjects(project.id);
    const text = await workspace.router.invoke('compose.configuration', { id: compose.id });
    expect(text).not.toContain('plain-');
    expect(text).toContain('${API_TOKEN}');
    expect(text).toContain('MODE=dev');
    expect(text).toContain('postgres:17');
  });

  it('ends a process by force only with a confirmation', async () => {
    const { id } = await start(await configure('nap', script(NAP)));
    await reached(id, 'running');
    await expect(workspace.router.invoke('executions.terminate', { id })).rejects.toThrow();
    expect(get(id).state).toBe('running');
    const { token } = await workspace.router.prepare('executions.terminate', { id });
    expect(await workspace.router.invoke('executions.terminate', { id }, token)).toMatchObject({ state: 'stopped' });
  });
});
