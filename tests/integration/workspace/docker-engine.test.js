import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, until, WorkspaceFixture } from '../../helpers/workspace.js';

const IMAGE = 'redis:7';
const enabled = process.env.TEST_DOCKER_ENGINE === '1';
if (enabled) process.env.DOCKER_CONFIG ??= path.join(userInfo().homedir, '.docker');

describe.skipIf(!enabled)('a real Docker engine', () => {
  const name = `gwtest${randomBytes(4).toString('hex')}`;
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' });
  let fixture;
  let workspace;
  let project;
  let compose;
  let port;
  const invoke = (id, args = {}) => workspace.router.invoke(id, args);
  const confirm = async (id, args) => {
    const preview = await workspace.router.prepare(id, args);
    return { preview, result: await workspace.router.invoke(id, args, preview.token) };
  };
  const finished = async (job) => {
    const result = await workspace.jobs.wait(job.id);
    expect(result).toMatchObject({ state: 'succeeded' });
    return result;
  };

  beforeAll(async () => {
    fixture = new WorkspaceFixture();
    workspace = fixture.workspace();
    port = await freePort();
    project = workspace.projects.registerProject({
      path: fixture.project(name, {
        'infra/compose.yml': `name: ${name}\nservices:\n  cache:\n    image: ${IMAGE}\n    environment: {API_TOKEN: visible-only-on-request}\n    ports: ["127.0.0.1:${port}:6379"]\n    volumes: ["data:/data"]\n    healthcheck: {test: [CMD, redis-cli, ping], interval: 1s, timeout: 2s, retries: 10}\n  broken:\n    image: ${IMAGE}\n    command: ["sh", "-c", "echo going down; exit 3"]\n    tmpfs: [/data]\n    profiles: [broken]\nvolumes: {data: }\n`,
        'image/Dockerfile': `FROM ${IMAGE}\nRUN echo built > /built\n`,
      }),
    });
    [compose] = workspace.compose.discoverComposeProjects(project.id);
  }, 60_000);

  afterAll(async () => {
    await fixture.dispose();
    for (const [list, remove] of [
      [['ps', '-aq', '--filter', `name=${name}`], ['rm', '-f']],
      [['volume', 'ls', '-q', '--filter', `name=${name}`], ['volume', 'rm']],
      [['network', 'ls', '-q', '--filter', `name=${name}`], ['network', 'rm']],
      [['image', 'ls', '-q', name], ['image', 'rm', '-f']],
    ]) {
      const ids = docker(...list).split('\n').filter(Boolean);
      if (ids.length) docker(...remove, ...ids);
    }
  }, 60_000);

  it('connects and finds the Compose file in a subfolder', async () => {
    expect(await invoke('docker.status', { refresh: true })).toMatchObject({ available: true, status: 'available' });
    expect(compose).toMatchObject({ composeFilePath: 'infra/compose.yml', label: name, profiles: ['broken'] });
    expect(await invoke('compose.validate', { id: compose.id })).toMatchObject({ valid: true });
  });

  it('runs an environment on Compose until it is healthy, with logs, metrics and the port owner', async () => {
    const environment = await invoke('environments.create', { environment: { name, components: [{ id: 'c', name: 'cache', type: 'compose', referenceId: compose.id }] } });
    await invoke('environments.start', { id: environment.id });
    expect(await workspace.orchestration.settled(environment.id)).toMatchObject({ state: 'ready' });
    const [service] = await invoke('compose.services', { id: compose.id });
    expect(service.containers[0]).toMatchObject({ state: 'running', health: 'healthy' });
    const container = await invoke('containers.inspect', { id: service.containers[0].id });
    expect(JSON.stringify(container)).not.toContain('visible-only-on-request');
    expect(await invoke('containers.reveal', { id: container.id, name: 'API_TOKEN' })).toBe('visible-only-on-request');
    expect((await invoke('docker.stats')).containers?.length ?? 1).toBeGreaterThan(0);
    expect((await invoke('logs.read', { kind: 'container', id: container.id })).some((line) => /Ready to accept connections/.test(line.text))).toBe(true);
    expect((await invoke('logs.read', { kind: 'compose', id: `${compose.id}/cache` })).length).toBeGreaterThan(0);
    expect((await workspace.ports.inspectPort(port)).listeners.some((entry) => entry.container?.startsWith(name))).toBe(true);
    const batches = [];
    workspace.logCenter.onLines((batch) => batches.push(batch));
    const { followId } = await invoke('logs.follow', { kind: 'container', id: container.id });
    await until(() => batches.flatMap((batch) => batch.lines).length > 0);
    workspace.logCenter.unfollow(followId);
    const job = await invoke('containers.execute', { id: container.id, line: 'redis-cli ping' });
    await finished(job);
    expect(workspace.jobs.logs(job.id).map((line) => line.text)).toContain('PONG');
    for (const [action, state] of [['pause', 'paused'], ['unpause', 'running'], ['restart', 'running'], ['stop', 'exited']]) expect((await invoke(`containers.${action}`, { id: container.id })).state).toBe(state);
    expect(await workspace.orchestration.stopEnvironment(environment.id)).toMatchObject({ state: expect.stringMatching(/stopped|idle/) });
    expect(docker('volume', 'ls', '-q')).toContain(`${name}_data`);
  }, 120_000);

  it('reports a service that fails', async () => {
    const environment = await invoke('environments.create', { environment: { name: `${name}-b`, components: [{ id: 'c', name: 'broken', type: 'compose', referenceId: compose.id, overrides: { services: ['broken'], profiles: ['broken'] } }] } });
    await invoke('environments.start', { id: environment.id });
    const status = await workspace.orchestration.settled(environment.id);
    expect(status.components[0]).toMatchObject({ state: 'failed' });
  }, 60_000);

  it('builds, removes and protects images, volumes and networks', async () => {
    await finished(await invoke('images.build', { projectId: project.id, directory: 'image', tag: `${name}:test` }));
    expect((await invoke('images.list')).some((image) => image.reference === `${name}:test`)).toBe(true);
    await confirm('images.remove', { id: `${name}:test` });
    const volume = `${name}_data`;
    await expect(invoke('volumes.remove', { name: volume })).rejects.toMatchObject({ code: 'confirmation-required' });
    await expect(confirm('volumes.remove', { name: volume })).rejects.toMatchObject({ category: 'docker' });
    await finished((await confirm('compose.down', { id: compose.id })).result);
    expect(docker('volume', 'ls', '-q')).toContain(volume);
    const removed = await confirm('volumes.remove', { name: volume });
    expect(removed.preview).toMatchObject({ typed: volume });
    expect(docker('volume', 'ls', '-q')).not.toContain(volume);
    const network = await invoke('networks.create', { name: `${name}-net` });
    await confirm('networks.remove', { id: network.id });
    expect((await invoke('networks.list')).some((entry) => entry.name === `${name}-net`)).toBe(false);
  }, 120_000);
});
