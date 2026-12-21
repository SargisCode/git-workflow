import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFakeDocker } from '../../helpers/fake-docker.js';
import { alive, freePort, posix, script, serverScript, until, WorkspaceFixture } from '../../helpers/workspace.js';

const NAP = 'setInterval(()=>{},1000)';

let fixture;
let workspace;
let project;
let docker;

const configure = (name, input) => workspace.configurations.createConfiguration(project.id, { name, ...input });
const run = (id, configuration, overrides = {}) => ({ id, name: id, type: 'run', referenceId: configuration.id, ...overrides });
const link = (sourceId, targetId, requirement = 'ready') => ({ sourceId, targetId, requirement });
const create = (components, dependencies = [], extra = {}) => workspace.orchestration.createEnvironment({ name: 'shop', components, dependencies, ...extra });
const begin = async (environment, options) => {
  workspace.orchestration.startEnvironment(environment.id, options);
  return workspace.orchestration.settled(environment.id);
};
const states = (status) => Object.fromEntries(status.components.map((entry) => [entry.name, entry.state]));
const pidOf = (status, name) => workspace.processes.getExecution(status.components.find((entry) => entry.name === name).executionId).pid;

beforeEach(() => {
  fixture = new WorkspaceFixture();
  workspace = fixture.workspace();
  project = workspace.projects.registerProject({ path: fixture.project('shop', { 'compose.yml': 'name: shop\nservices:\n  db:\n    image: postgres:17\n' }) });
  if (posix) {
    docker = installFakeDocker(fixture.root, { containers: [{ name: 'cache' }, { name: 'shop-db-1', Config: { Image: 'postgres:17', Env: ['POSTGRES_PASSWORD=fakesecret'], Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'db' } } }] });
    workspace.settings.update('docker', { executable: docker.executable });
  }
});

afterEach(() => fixture.dispose());

describe('environments', () => {
  it('starts in dependency order, waits until each is ready, and stops in reverse', async () => {
    const [apiPort, webPort] = [await freePort(), await freePort()];
    const api = await configure('api', { ...serverScript(apiPort), expectedPorts: [apiPort] });
    const web = await configure('web', { ...serverScript(webPort, `const s=require('node:net').connect(${apiPort},'127.0.0.1');s.on('error',()=>process.exit(9));s.on('connect',()=>s.end());`), expectedPorts: [webPort] });
    const worker = await configure('worker', script(NAP));
    const environment = await create([run('web', web), run('api', api), run('worker', worker)], [link('api', 'web')]);
    const order = [];
    workspace.events.subscribe('process.*', (event) => ['process.started', 'process.ready', 'process.stopped'].includes(event.type) && order.push(`${event.source.name} ${event.type.slice(8)}`));
    const status = await begin(environment);
    expect(status).toMatchObject({ state: 'ready' });
    expect(states(status)).toEqual({ web: 'ready', api: 'ready', worker: 'ready' });
    expect(order.indexOf('api ready')).toBeLessThan(order.indexOf('web started'));
    expect(order.indexOf('worker started')).toBeLessThan(order.indexOf('api ready'));
    expect((await workspace.orchestration.stopEnvironment(environment.id)).state).toBe('stopped');
    expect(order.indexOf('web stopped')).toBeLessThan(order.indexOf('api stopped'));
  });

  it('blocks what depends on a failure, keeps the rest, then retries only what failed', async () => {
    const api = await configure('api', script('process.exit(4)'));
    const task = { type: 'task' };
    await workspace.configurations.updateConfiguration(api.id, task);
    const web = await configure('web', script(NAP));
    const other = await configure('other', script(NAP));
    const environment = await create([run('api', api), run('web', web), run('other', other)], [link('api', 'web', 'completed')]);
    const failed = await begin(environment);
    expect(failed.state).toBe('partial');
    expect(states(failed)).toEqual({ api: 'failed', web: 'blocked', other: 'ready' });
    expect(failed.components.find((entry) => entry.name === 'web').detail).toContain('“api” is not completed');
    expect(workspace.notifications.list().map((entry) => entry.type)).toContain('environment.failed');
    const pid = pidOf(failed, 'other');
    await workspace.configurations.updateConfiguration(api.id, script('process.exit(0)'));
    workspace.orchestration.retryFailed(environment.id);
    const retried = await workspace.orchestration.settled(environment.id);
    expect(states(retried)).toEqual({ api: 'completed', web: 'ready', other: 'ready' });
    expect(retried.state).toBe('ready');
    expect(pidOf(retried, 'other')).toBe(pid);
  });

  it('can stop what it started when something fails', async () => {
    const good = await configure('good', script(NAP));
    const bad = await configure('bad', { ...script('process.exit(1)'), type: 'task' });
    const environment = await create([run('good', good), run('bad', bad)], [link('good', 'bad')], { startupPolicy: { onFailure: 'stop-started', timeout: 10_000 } });
    expect(states(await begin(environment))).toEqual({ good: 'stopped', bad: 'failed' });
    expect(workspace.processes.listExecutions({ activeOnly: true })).toEqual([]);
  });

  it('refuses circular dependencies and names them', async () => {
    const nap = await configure('nap', script(NAP));
    await expect(create([run('a', nap), run('b', nap)], [link('a', 'b'), link('b', 'a')])).rejects.toMatchObject({ code: 'circular-dependency', message: expect.stringContaining('a → b → a') });
  });

  it('starts a selection together with what it needs, and profiles', async () => {
    const nap = { ...script(NAP), allowMultipleInstances: true };
    const [db, api, web] = [await configure('db', nap), await configure('api', nap), await configure('web', nap)];
    const environment = await create([run('db', db), run('api', api), run('web', web)], [link('db', 'api')], { profiles: [{ name: 'Backend', componentIds: ['api'] }] });
    expect(states(await begin(environment, { profileId: environment.profiles[0].id }))).toEqual({ db: 'ready', api: 'ready', web: 'idle' });
  });

  it('cancels a running start and cleans up', async () => {
    const port = await freePort();
    const slow = await configure('slow', { ...script(NAP), expectedPorts: [port] });
    const after = await configure('after', script(NAP));
    const environment = await create([run('slow', slow), run('after', after)], [link('slow', 'after')]);
    workspace.orchestration.startEnvironment(environment.id);
    const started = await until(() => {
      const status = workspace.orchestration.getEnvironmentStatus(environment.id);
      return status.components[0].state === 'started' && status;
    });
    expect(() => workspace.orchestration.startEnvironment(environment.id)).toThrow(/is starting/);
    const pid = pidOf(started, 'slow');
    const stopped = await workspace.orchestration.stopEnvironment(environment.id);
    expect(stopped.state).toBe('stopped');
    expect(alive(pid)).toBe(false);
  });

  it('notices a component that ends later', async () => {
    const signal = path.join(fixture.root, 'end-short');
    const short = await configure('short', script(`setInterval(()=>require('node:fs').existsSync(${JSON.stringify(signal)})&&process.exit(5),50)`));
    const long = await configure('long', script(NAP));
    const environment = await create([run('short', short), run('long', long)]);
    expect((await begin(environment)).state).toBe('ready');
    writeFileSync(signal, '');
    await until(() => workspace.orchestration.getEnvironmentStatus(environment.id).state === 'partial');
  });

  it('gives variables to components: configuration, then environment, then component', async () => {
    const show = await configure('show', { ...script("console.log([process.env.A,process.env.B,process.env.C].join(' '))"), type: 'task', environmentVariables: [{ name: 'A', value: 'config' }, { name: 'B', value: 'config' }, { name: 'C', value: 'config' }] });
    const environment = await create([run('show', show, { overrides: { variables: [{ name: 'C', value: 'component' }] } })], [], { variables: [{ name: 'B', value: 'environment' }, { name: 'C', value: 'environment' }] });
    const status = await begin(environment);
    expect(workspace.processes.getExecutionLogs(status.components[0].executionId).map((line) => line.text)).toContain('config environment component');
  });

  it('updates components while keeping their identity, and deletes', async () => {
    const nap = await configure('nap', script(NAP));
    const environment = await create([run('a', nap), run('b', nap)], [link('a', 'b')], { profiles: [{ name: 'P', componentIds: ['a'] }] });
    const [first] = environment.components;
    const updated = await workspace.orchestration.updateEnvironment(environment.id, { name: 'renamed', components: [{ id: first.id, name: 'a2', type: 'run', referenceId: nap.id }, run('new', nap)], dependencies: [link(first.id, 'new')] });
    expect(updated.components[0]).toMatchObject({ id: first.id, name: 'a2' });
    expect(updated.dependencies).toMatchObject([{ sourceId: first.id, targetId: updated.components[1].id }]);
    expect(workspace.orchestration.removeEnvironment(environment.id)).toEqual({ deleted: true });
    expect(workspace.orchestration.listEnvironments()).toEqual([]);
  });

  it('refuses to start while a needed component is missing', async () => {
    const nap = await configure('nap', script(NAP));
    const environment = await create([run('a', nap)]);
    workspace.configurations.deleteConfiguration(nap.id);
    expect(workspace.orchestration.validateEnvironment(environment.id)).toMatchObject({ valid: false, problems: [{ code: 'missing-reference' }] });
    expect(states(await begin(environment))).toEqual({ a: 'failed' });
  });
});

describe.skipIf(!posix)('environments with Docker', () => {
  it('starts Compose and containers first, and stops them without deleting anything', async () => {
    const [compose] = workspace.compose.discoverComposeProjects(project.id);
    const api = await configure('api', script(NAP));
    const environment = await create([{ id: 'db', name: 'db', type: 'compose', referenceId: compose.id }, { id: 'cache', name: 'cache', type: 'container', referenceId: 'cache' }, run('api', api)], [link('db', 'api'), link('cache', 'api')]);
    const status = await begin(environment);
    expect(states(status)).toEqual({ db: 'ready', cache: 'ready', api: 'ready' });
    await workspace.orchestration.stopEnvironment(environment.id);
    expect([docker.stateOf('cache'), docker.stateOf('shop-db-1')]).toEqual(['exited', 'exited']);
    const calls = docker.calls().map((call) => call.join(' '));
    expect(calls.some((call) => / down| rm |--volumes/.test(` ${call} `))).toBe(false);
  });

  it('keeps infrastructure when the policy says so', async () => {
    const environment = await create([{ id: 'cache', name: 'cache', type: 'container', referenceId: 'cache' }], [], { shutdownPolicy: 'keep-infrastructure' });
    await begin(environment);
    await workspace.orchestration.stopEnvironment(environment.id);
    expect(docker.stateOf('cache')).toBe('running');
  });

  it('blocks the services when Compose fails, with the reason from Docker', async () => {
    docker.set('compose-fails', true);
    const [compose] = workspace.compose.discoverComposeProjects(project.id);
    const api = await configure('api', script(NAP));
    const environment = await create([{ id: 'db', name: 'db', type: 'compose', referenceId: compose.id }, run('api', api)], [link('db', 'api')]);
    const status = await begin(environment);
    expect(states(status)).toEqual({ db: 'failed', api: 'blocked' });
    expect(status.components[0].error.diagnostics).toContain('port is already allocated');
  });
});

describe.skipIf(!posix)('Docker without a real engine', () => {
  it('explains a stopped engine and recovers', async () => {
    expect(await workspace.docker.getConnectionStatus({ refresh: true })).toMatchObject({ status: 'available' });
    docker.set('down', true);
    expect(await workspace.docker.getConnectionStatus({ refresh: true })).toMatchObject({ status: 'engine-not-running', available: false });
    expect(workspace.notifications.list()[0]).toMatchObject({ type: 'docker.disconnected' });
    await expect(workspace.docker.listContainers({ refresh: true })).rejects.toMatchObject({ code: 'engine-unavailable' });
    docker.set('down', false);
    expect(await workspace.docker.getConnectionStatus({ refresh: true })).toMatchObject({ available: true });
  });

  it('explains a missing command-line tool', async () => {
    workspace.settings.update('docker', { executable: '/nope/docker' });
    expect(await workspace.docker.getConnectionStatus({ refresh: true })).toMatchObject({ status: 'cli-missing' });
  });

  it('removes a container only after a matching confirmation', async () => {
    const [container] = (await workspace.docker.listContainers()).filter((entry) => entry.name === 'cache');
    await expect(workspace.router.invoke('containers.remove', { id: container.id })).rejects.toMatchObject({ code: 'confirmation-required' });
    expect(docker.stateOf('cache')).toBe('exited');
    const { token } = await workspace.router.prepare('containers.remove', { id: container.id });
    await workspace.router.invoke('containers.remove', { id: container.id }, token);
    expect(docker.stateOf('cache')).toBe('removed');
  });

  it('masks container secrets until they are asked for', async () => {
    const container = await workspace.router.invoke('containers.inspect', { id: 'shop-db-1' });
    expect(JSON.stringify(container)).not.toContain('fakesecret');
    expect(await workspace.router.invoke('containers.reveal', { id: 'shop-db-1', name: 'POSTGRES_PASSWORD' })).toBe('fakesecret');
  });
});
