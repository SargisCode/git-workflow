import { describe, expect, it } from 'vitest';
import yaml from 'yaml';
import { describeCompose, parseComposePort } from '../../../src/workspace/docker/compose-file.js';
import { connectionProblem, dockerFailure } from '../../../src/workspace/docker/docker-errors.js';
import { withDockerTime } from '../../../src/workspace/docker/docker-service.js';
import { jsonList, mapContainer, mapContainerDetails, mapImage, mapStats, mapVolume, parseSize } from '../../../src/workspace/docker/mapping.js';
import { findCycle, layers, withPrerequisites } from '../../../src/workspace/orchestration/graph.js';

const raw = {
  Id: 'a'.repeat(64),
  Name: '/shop-db-1',
  Image: 'sha256:1',
  Created: '2026-12-01T10:00:00Z',
  State: { Status: 'running', Running: true, StartedAt: '2026-12-01T10:00:01Z', Health: { Status: 'healthy', Log: [] } },
  Config: { Image: 'postgres:17', Env: ['POSTGRES_PASSWORD=abc', 'PGDATA=/data', 'URL=postgres://u:p4ss@db/x', 'EQ=a=b'], Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'db' } },
  NetworkSettings: { Ports: { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '5433' }], '80/tcp': null }, Networks: { shop_default: { IPAddress: '172.1.0.2' } } },
  Mounts: [{ Type: 'volume', Name: 'shop_data', Source: '/x', Destination: '/data', RW: true }],
  HostConfig: { RestartPolicy: { Name: 'always' } },
};

describe('Docker responses', () => {
  it('maps a container', () => {
    expect(mapContainer(raw)).toMatchObject({ name: 'shop-db-1', image: 'postgres:17', state: 'running', health: 'healthy', composeProject: 'shop', composeService: 'db', exitCode: null, volumes: ['shop_data'], networks: ['shop_default'], ports: [{ containerPort: 5432, hostPort: 5433 }, { containerPort: 80, hostPort: null }] });
  });

  it('masks sensitive variables only', () => {
    const { environment } = mapContainerDetails(raw);
    expect(environment.map((entry) => [entry.name, entry.masked])).toEqual([['POSTGRES_PASSWORD', true], ['PGDATA', false], ['URL', true], ['EQ', false]]);
    expect(JSON.stringify(mapContainerDetails(raw))).not.toMatch(/abc|p4ss/);
    expect(environment[3].value).toBe('a=b');
  });

  it('maps images, volumes and metrics', () => {
    const containers = [mapContainer(raw)];
    expect(mapImage({ ID: 'sha256:1', Repository: 'postgres', Tag: '17', Size: '439MB', CreatedAt: '2026-12-16 06:25:28 +0400 +04' }, containers)).toMatchObject({ reference: 'postgres:17', dangling: false, size: 439e6, createdAt: Date.parse('2026-12-16T06:25:28+04:00'), containers: [{ name: 'shop-db-1' }] });
    expect(mapImage({ ID: 'sha256:2', Repository: '<none>', Tag: '<none>', Size: '1kB' }, containers)).toMatchObject({ reference: 'sha256:2', dangling: true, containers: [] });
    expect(mapVolume({ Name: 'shop_data', Driver: 'local', Labels: 'com.docker.compose.project=shop,x=y' }, containers)).toMatchObject({ unused: false, composeProject: 'shop' });
    expect(mapStats({ Container: 'x', Name: 'n', CPUPerc: '12.50%', MemUsage: '42.46MiB / 7.749GiB', MemPerc: '0.54%', NetIO: '82.7kB / 61.9kB', BlockIO: '0B / 81.5MB', PIDs: '6' })).toMatchObject({ cpu: 12.5, memory: 44522537, networkIn: 82700, blockRead: 0, processes: 6 });
    expect(parseSize('N/A')).toBeNull();
  });

  it('reads both JSON lists and JSON lines', () => {
    expect(jsonList('[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(jsonList('{"a":1}\n{"a":2}\n')).toEqual([{ a: 1 }, { a: 2 }]);
    expect(jsonList('')).toEqual([]);
  });

  it.each([
    ['Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?', 'engine-not-running'],
    ['failed to connect to the docker API at unix:///nope.sock; check if the path is correct', 'engine-not-running'],
    ['permission denied while trying to connect to the Docker daemon socket', 'permission-denied'],
    ['unable to resolve docker endpoint: context "nope": context not found', 'context-error'],
  ])('explains %s', (text, status) => {
    expect(connectionProblem(text)).toMatchObject({ status });
  });

  it('keeps passwords out of errors', () => {
    expect(dockerFailure('pull access denied https://me:topsecret@registry/x').diagnostics).not.toContain('topsecret');
  });

  it('uses the time Docker recorded', () => {
    expect(withDockerTime({ at: 1, text: '2026-12-20T10:00:00.5Z hello' })).toMatchObject({ at: Date.parse('2026-12-20T10:00:00.5Z'), text: 'hello' });
    expect(withDockerTime({ at: 1, text: 'db-1  | 2026-12-20T10:00:00.5Z hello' })).toMatchObject({ text: 'db-1 | hello' });
    expect(withDockerTime({ at: 1, text: 'plain' })).toEqual({ at: 1, text: 'plain' });
  });
});

describe('Compose files', () => {
  it('finds services, dependencies, ports, profiles, volumes and networks', () => {
    const result = describeCompose(yaml.parse('name: shop\nservices:\n  db:\n    image: postgres:17\n    ports: ["5432:5432"]\n    volumes: ["data:/var/lib", "./x:/x"]\n    healthcheck: {test: [CMD, true]}\n  api:\n    build: .\n    depends_on: {db: {condition: service_healthy}}\n    networks: [back]\n  tools:\n    image: x\n    profiles: [debug]\n    depends_on: [db]\nvolumes: {data: }\nnetworks: {back: }\n'));
    expect(result).toMatchObject({ name: 'shop', profiles: ['debug'], volumes: ['data'], networks: ['back'] });
    expect(result.services[0]).toMatchObject({ name: 'db', volumes: ['data'], hasHealthCheck: true, ports: [{ target: 5432, published: '5432' }] });
    expect(result.services[1].dependsOn).toEqual([{ service: 'db', condition: 'service_healthy' }]);
    expect(result.services[2].dependsOn).toEqual([{ service: 'db', condition: 'service_started' }]);
  });

  it.each([['80', null, 80], ['127.0.0.1:8080:80/udp', '8080', 80], ['[::1]:8080:80', '8080', 80], ['${PORT:-5000}:80', '5000', 80]])('reads the port %s', (text, published, target) => {
    expect(parseComposePort(text)).toMatchObject({ published, target });
  });

  it('refuses something that is not a Compose file', () => {
    expect(() => describeCompose('text')).toThrow(/not a Compose file/);
  });
});

describe('dependency graph', () => {
  const edge = (source, target) => ({ source, target });

  it('orders independent components together and dependents later', () => {
    expect(layers(['web', 'api', 'db', 'redis'], [edge('db', 'api'), edge('redis', 'api'), edge('api', 'web')])).toEqual([['db', 'redis'], ['api'], ['web']]);
  });

  it('finds a cycle and names its members', () => {
    expect(findCycle(['a', 'b', 'c', 'd'], [edge('a', 'b'), edge('b', 'c'), edge('c', 'b'), edge('a', 'd')])).toEqual(['b', 'c', 'b']);
    expect(findCycle(['a'], [edge('a', 'a')])).toEqual(['a', 'a']);
    expect(findCycle(['a', 'b', 'c'], [edge('a', 'c'), edge('b', 'c'), edge('a', 'b')])).toBeNull();
  });

  it('adds what a selection needs', () => {
    expect([...withPrerequisites(['web'], [edge('db', 'api'), edge('api', 'web'), edge('db', 'worker')])].sort()).toEqual(['api', 'db', 'web']);
  });
});
