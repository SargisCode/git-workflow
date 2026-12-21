import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const containerOf = (name, extra = {}) => ({
  Id: Buffer.from(name.padEnd(32, '.')).toString('hex').slice(0, 64),
  Name: `/${name}`,
  Image: 'sha256:img',
  Created: '2026-12-01T10:00:00Z',
  State: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: '2026-12-01T10:00:00Z', FinishedAt: '2026-12-01T11:00:00Z' },
  Config: { Image: 'postgres:17', Env: ['POSTGRES_PASSWORD=fakesecret', 'PGDATA=/data'], Labels: {} },
  NetworkSettings: { Ports: {}, Networks: {} },
  Mounts: [],
  HostConfig: { RestartPolicy: { Name: 'no' } },
  ...extra,
});

export function installFakeDocker(dir, { containers = [] } = {}) {
  const stateFile = path.join(dir, 'fake-docker.json');
  writeFileSync(stateFile, JSON.stringify(containers.map(({ name, ...extra }) => containerOf(name, extra))));
  for (const container of containers) if (container.State?.Running) writeFileSync(`${stateFile}.${container.name}`, 'running');
  const executable = path.join(dir, 'docker');
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(import.meta.url)}" "${stateFile}" "$@"\n`);
  chmodSync(executable, 0o755);
  return {
    executable,
    calls: () => (existsSync(`${stateFile}-calls`) ? readFileSync(`${stateFile}-calls`, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []),
    stateOf: (name) => (existsSync(`${stateFile}.${name}`) ? readFileSync(`${stateFile}.${name}`, 'utf8') : 'exited'),
    stop: (name) => writeFileSync(`${stateFile}.${name}`, 'exited'),
    configure: (text) => writeFileSync(`${stateFile}-config`, text),
    set: (flag, value) => writeFileSync(`${stateFile}-${flag}`, value ? '1' : ''),
  };
}

const QUIET = new Set(['ls', 'inspect', 'ps', 'version', 'stats']);

function serve(stateFile, argv) {
  const flag = (name) => existsSync(`${stateFile}-${name}`) && readFileSync(`${stateFile}-${name}`, 'utf8') === '1';
  const write = (name, state) => writeFileSync(`${stateFile}.${name}`, state);
  const print = (text) => process.stdout.write(`${text}\n`);
  const fail = (text) => {
    process.stderr.write(`${text}\n`);
    process.exitCode = 1;
  };
  const containers = JSON.parse(readFileSync(stateFile, 'utf8')).flatMap((container) => {
    const name = container.Name.slice(1);
    const state = existsSync(`${stateFile}.${name}`) ? readFileSync(`${stateFile}.${name}`, 'utf8') : 'exited';
    return state === 'removed' ? [] : [{ ...container, State: { ...container.State, Status: state, Running: state === 'running' } }];
  });
  const find = (id) => containers.find((entry) => entry.Id === id || entry.Name === `/${id}`);
  const nameOf = (container) => container.Name.slice(1);
  const args = argv[0] === 'container' ? argv.slice(1) : argv;
  const [command] = args;
  const composeAction = command === 'compose' ? args.find((entry) => ['up', 'stop', 'down', 'config', 'ps', 'version', 'restart', 'logs'].includes(entry)) : null;
  if (!QUIET.has(composeAction ?? command)) appendFileSync(`${stateFile}-calls`, `${JSON.stringify(args)}\n`);
  if (command === 'context') return print(JSON.stringify({ Name: 'fake', Current: true, DockerEndpoint: 'unix:///fake.sock' }));
  if (composeAction === 'version') return print('5.0.0');
  if (flag('down')) return fail('Cannot connect to the Docker daemon at unix:///fake.sock. Is the docker daemon running?');
  if (command === 'version') return print(JSON.stringify({ Client: { Version: '29.0.0' }, Server: { Version: '29.0.0', Os: 'linux', Arch: 'amd64' } }));
  if (command === 'ls') return print(containers.map((entry) => entry.Id).join('\n'));
  if (command === 'inspect') {
    const wanted = args.slice(1).filter((entry) => !entry.startsWith('-')).map((id) => [id, find(id)]);
    for (const [id, container] of wanted) if (!container) fail(`Error response from daemon: No such container: ${id}`);
    return print(JSON.stringify(wanted.map(([, container]) => container).filter(Boolean)));
  }
  if (['start', 'stop', 'restart', 'rm'].includes(command)) {
    const container = find(args.at(-1));
    if (!container) return fail(`Error response from daemon: No such container: ${args.at(-1)}`);
    const forced = args.includes('--force') || args.includes('-f');
    if (command === 'rm' && container.State.Running && !forced) return fail('cannot remove container: container is running: stop the container before removing or force remove');
    write(nameOf(container), { start: 'running', restart: 'running', stop: 'exited', rm: 'removed' }[command]);
    return print(container.Id);
  }
  const composed = containers.filter((entry) => entry.Config.Labels['com.docker.compose.service']);
  if (composeAction === 'up' && flag('compose-fails')) return fail('Error response from daemon: driver failed programming external connectivity: Bind for 0.0.0.0:5432 failed: port is already allocated');
  if (composeAction === 'up' || composeAction === 'stop') for (const entry of composed) write(nameOf(entry), composeAction === 'up' ? 'running' : 'exited');
  if (composeAction === 'ps') return print(composed.map((entry) => JSON.stringify({ ID: entry.Id.slice(0, 12), Name: nameOf(entry), Service: entry.Config.Labels['com.docker.compose.service'], State: entry.State.Status, Health: '', ExitCode: entry.State.ExitCode, Status: entry.State.Status, Publishers: [] })).join('\n'));
  if (composeAction === 'config') return print(existsSync(`${stateFile}-config`) ? readFileSync(`${stateFile}-config`, 'utf8') : 'name: shop');
  return print('ok');
}

if (process.argv[2] && process.argv[1] === fileURLToPath(import.meta.url)) serve(process.argv[2], process.argv.slice(3));
