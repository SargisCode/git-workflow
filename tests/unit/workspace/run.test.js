import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { parseDotenv } from '../../../src/workspace/run/dotenv.js';
import { baseEnvironment, resolveEnvironment } from '../../../src/workspace/run/environment.js';
import { evaluateHealth, waitUntilHealthy } from '../../../src/workspace/run/health.js';
import { LineAssembler, severityOf } from '../../../src/workspace/run/log-lines.js';
import { LogBuffer } from '../../../src/workspace/run/log-store.js';
import { PortService } from '../../../src/workspace/run/port-service.js';
import { canTransition, StateMachine, STATES } from '../../../src/workspace/run/states.js';
import { Redactor } from '../../../src/workspace/core/redact.js';
import { descendants, parseLsof, parseNetstat, parsePs, parseSs } from '../../../src/workspace/platform/process-table.js';
import { parseProcNetTcp } from '../../../src/workspace/platform/linux.js';
import { parseVmStat } from '../../../src/workspace/platform/darwin.js';
import { projectState } from '../../../src/workspace/projects/project-view.js';

describe('process states', () => {
  it('follows the documented transitions', () => {
    for (const [from, to] of [['idle', 'starting'], ['starting', 'running'], ['starting', 'failed'], ['running', 'stopping'], ['stopping', 'stopped'], ['running', 'exited']]) expect(canTransition(from, to)).toBe(true);
  });

  it('refuses invalid transitions and never leaves a final state', () => {
    const machine = new StateMachine();
    expect(() => machine.to('running')).toThrow(/cannot go from idle to running/);
    machine.to('starting');
    machine.to('failed');
    for (const state of STATES) expect(canTransition(machine.state, state)).toBe(false);
  });
});

describe('environment files', () => {
  it('reads the common dotenv syntax', () => {
    const { variables, problems } = parseDotenv('# c\nexport A=1\nB = two words # note\nC="line\\nnext"\nD=\'raw $X\'\nE="multi\nline"\nF=\nG=a#b\n');
    expect(problems).toEqual([]);
    expect(variables).toEqual({ A: '1', B: 'two words', C: 'line\nnext', D: 'raw $X', E: 'multi\nline', F: '', G: 'a#b' });
  });

  it('explains what it cannot read', () => {
    const { problems } = parseDotenv('A=1\nnot valid\nB="open');
    expect(problems).toEqual(['Line 2: expected NAME=value.', 'Line 3: the quote opened for B is never closed.']);
  });

  it('warns instead of expanding references or commands', () => {
    const { variables, warnings } = parseDotenv('A=$(whoami)\nB=${HOME}/x');
    expect(variables).toEqual({ A: '$(whoami)', B: '${HOME}/x' });
    expect(warnings).toHaveLength(2);
  });
});

describe('environment precedence', () => {
  it('lets later layers win and never changes the inherited environment', () => {
    const inherited = { PATH: '/bin', A: 'system', ELECTRON_RUN_AS_NODE: '1' };
    const layer = (values, secrets = []) => ({ values, secretNames: new Set(secrets) });
    const result = resolveEnvironment({ inherited, cwd: '/', layers: [layer({ A: 'config', B: 'config' }), layer({ B: 'environment', S: 'topsecret' }, ['S'])] });
    expect(result.env).toEqual({ PATH: '/bin', A: 'config', B: 'environment', S: 'topsecret' });
    expect(result.sensitive).toEqual(['topsecret']);
    expect(inherited).toEqual({ PATH: '/bin', A: 'system', ELECTRON_RUN_AS_NODE: '1' });
  });

  it('removes only the variables of the app itself', () => {
    expect(baseEnvironment({ HOME: '/h', ELECTRON_X: '1', CHROME_DESKTOP: 'x', GIT_WORKFLOW_HOME: 'y' })).toEqual({ HOME: '/h' });
  });
});

describe('health checks', () => {
  const check = (extra) => ({ initialDelay: 0, interval: 5, timeout: 1000, maxAttempts: 3, arguments: [], expectedExitCode: 0, ...extra });

  it('checks the HTTP status', async () => {
    const server = http.createServer((_request, response) => {
      response.statusCode = 404;
      response.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    expect(await evaluateHealth(check({ type: 'http', url, expectedStatus: 404 }))).toMatchObject({ healthy: true });
    expect(await evaluateHealth(check({ type: 'http', url, expectedStatus: 200 }))).toMatchObject({ healthy: false, detail: 'Answered with status 404, expected 200' });
    await new Promise((resolve) => server.close(resolve));
  });

  it('checks a command by its exit code', async () => {
    const command = (code) => check({ type: 'command', executable: process.execPath, arguments: ['-e', `process.exit(${code})`], timeout: 10_000 });
    expect((await evaluateHealth(command(0))).healthy).toBe(true);
    expect((await evaluateHealth(command(3))).healthy).toBe(false);
  });

  it('checks container health, falling back to its state', async () => {
    const container = (value) => ({ containerHealth: async () => value });
    const docker = check({ type: 'docker', container: 'db' });
    expect((await evaluateHealth(docker, container({ state: 'running', health: 'starting' }))).healthy).toBe(false);
    expect((await evaluateHealth(docker, container({ state: 'running', health: 'healthy' }))).healthy).toBe(true);
    expect((await evaluateHealth(docker, container({ state: 'running', health: null }))).healthy).toBe(true);
    expect((await evaluateHealth(docker, container(null))).healthy).toBe(false);
  });

  it('tells ready, unhealthy, timeout and cancelled apart', async () => {
    let tries = 0;
    const process = check({ type: 'process' });
    expect(await waitUntilHealthy(process, { isAlive: () => (tries += 1) === 3 })).toMatchObject({ status: 'ready', attempts: 3 });
    expect(await waitUntilHealthy(process, { isAlive: () => false })).toMatchObject({ status: 'unhealthy' });
    expect(await waitUntilHealthy({ ...process, maxAttempts: 1000, interval: 20 }, { isAlive: () => false }, { timeout: 50 })).toMatchObject({ status: 'timeout' });
    expect(await waitUntilHealthy(process, { isAlive: () => false }, { signal: AbortSignal.abort() })).toMatchObject({ status: 'cancelled' });
  });
});

describe('log lines', () => {
  const collect = (redactor) => {
    const lines = [];
    return { lines, assembler: new LineAssembler({ redactor, emit: (entries) => lines.push(...entries) }) };
  };

  it('joins chunks, splits multi-byte characters safely and strips colours', () => {
    const { lines, assembler } = collect();
    const bytes = Buffer.from('\u001b[31mé1\u001b[0m\r\ntwo\nrest');
    for (const byte of bytes) assembler.write('stdout', Buffer.from([byte]));
    assembler.end();
    expect(lines.map((line) => line.text)).toEqual(['é1', 'two', 'rest']);
  });

  it('redacts a secret that arrives in two chunks', () => {
    const { lines, assembler } = collect(new Redactor(['s3cr3tvalue']));
    assembler.write('stderr', 'token s3cr');
    assembler.write('stderr', '3tvalue end\n');
    expect(lines[0].text).toBe('token •••••••• end');
  });

  it('bounds one endless line', () => {
    const { lines, assembler } = collect();
    assembler.write('stdout', 'x'.repeat(100_000));
    assembler.end();
    expect(lines.length).toBeGreaterThan(5);
    expect(Math.max(...lines.map((line) => line.text.length))).toBeLessThanOrEqual(16 * 1024);
  });

  it('recognizes severities', () => {
    expect(severityOf('TypeError: x')).toBe('info');
    expect(severityOf('Error: x')).toBe('error');
    expect(severityOf('npm WARN old')).toBe('warning');
    expect(severityOf('Found 0 errors')).toBe('info');
  });

  it('keeps a bounded number of lines', () => {
    const buffer = new LogBuffer({ limit: 100 });
    for (let index = 0; index < 1000; index += 1) buffer.push([{ at: 1, stream: 'stdout', severity: 'info', text: String(index) }]);
    expect(buffer.length).toBeLessThanOrEqual(120);
    expect(buffer.tail(1)[0]).toMatchObject({ text: '999', seq: 1000 });
  });
});

describe('platform output', () => {
  it('reads ps and finds a process tree, including its group', () => {
    const table = parsePs(['  10     1    10 Ss    0,5  1024 Sun Dec 20 14:54:22 2026 /bin/npm run dev', '  11    10    10 S     1.5  2048 Sun Dec 20 14:54:23 2026 node', '  12     1    10 S     0.0  1024 Sun Dec 20 14:54:23 2026 orphan', '  13    11    13 Z     0.0     0 Sun Dec 20 14:54:23 2026 dead', '  99     1    99 S     0.0  1024 Sun Dec 20 14:54:23 2026 other'].join('\n'));
    expect(table.get(10)).toMatchObject({ ppid: 1, cpu: 0.5, memory: 1024 * 1024, command: '/bin/npm run dev', startedAt: new Date(2026, 11, 20, 14, 54, 22).getTime() });
    expect(descendants(table, 10).map((entry) => entry.pid).sort()).toEqual([10, 11, 12]);
    expect(descendants(table, 10, { groups: false }).map((entry) => entry.pid).sort()).toEqual([10, 11]);
  });

  it('reads listeners from lsof, ss, netstat and /proc', () => {
    expect(parseLsof('p42\ncnode\nf20\ntIPv4\nn127.0.0.1:3000\nf21\ntIPv6\nn[::1]:3000\np43\ncpostgres\nf5\ntIPv4\nn*:5432\n')).toEqual([
      { port: 3000, address: '::1', protocol: 'tcp6', pid: 42, process: 'node' },
      { port: 3000, address: '127.0.0.1', protocol: 'tcp', pid: 42, process: 'node' },
      { port: 5432, address: '*', protocol: 'tcp', pid: 43, process: 'postgres' },
    ].sort((a, b) => a.port - b.port || a.address.localeCompare(b.address)));
    expect(parseSs('LISTEN 0 511 *:3000 *:* users:(("node",pid=7,fd=19))\nLISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*\n')).toEqual([
      { port: 53, address: '127.0.0.53', protocol: 'tcp', pid: null, process: null },
      { port: 3000, address: '*', protocol: 'tcp6', pid: 7, process: 'node' },
    ]);
    expect(parseNetstat('  TCP    0.0.0.0:135   0.0.0.0:0   LISTENING   900\r\n  TCP    [::]:80   [::]:0   LISTENING   4\r\n')).toMatchObject([{ port: 80, protocol: 'tcp6', pid: 4 }, { port: 135, address: '0.0.0.0', pid: 900 }]);
    expect(parseProcNetTcp('  sl  local_address\n   0: 0100007F:0BB8 00000000:0000 0A 0\n   1: 0100007F:0BB9 00000000:0000 01 0\n', 'tcp')).toMatchObject([{ port: 3000, address: '127.0.0.1' }]);
  });

  it('reads the used memory of macOS', () => {
    const text = 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nAnonymous pages:  100.\nPages purgeable:  10.\nPages wired down:  20.\nPages occupied by compressor:  5.\n';
    expect(parseVmStat(text, 10 ** 9)).toBe(115 * 4096);
  });
});

describe('port conflicts', () => {
  const ports = (listeners, owner) => {
    const service = new PortService({ platform: { listeners: async () => listeners } });
    if (owner) service.addOwnerLookup(async () => () => owner);
    return service;
  };
  const listener = { port: 3000, address: '*', protocol: 'tcp', pid: 9, process: 'node' };

  it('passes when every port is free', async () => {
    await expect(ports([listener]).assertAvailable([3001], 'api')).resolves.toBeUndefined();
  });

  it('names an unrelated program', async () => {
    await expect(ports([listener]).assertAvailable([3000], 'api')).rejects.toMatchObject({ code: 'port-occupied', message: 'Port 3000 is already used by node (PID 9).', data: { conflicts: [{ port: 3000, listeners: [{ managed: false }] }] } });
  });

  it('tells processes of Prism and containers apart', async () => {
    await expect(ports([listener], { managed: true, owner: 'web' }).assertAvailable([3000], 'api')).rejects.toThrow('“web”, started by Prism');
    await expect(ports([listener], { container: 'db' }).assertAvailable([3000], 'api')).rejects.toThrow('the container db');
  });
});

describe('project state', () => {
  const project = { availabilityStatus: 'available' };
  const configurations = [{ id: 'api', isRequired: true, enabled: true }, { id: 'web', isRequired: true, enabled: true }, { id: 'test', isRequired: false, enabled: true }];
  const run = (configurationId, state = 'running', readiness = 'ready') => ({ id: configurationId, configurationId, state, readiness });
  it.each([
    [[], 'not-running'],
    [[run('api')], 'partial'],
    [[run('api'), run('web')], 'running'],
    [[run('api'), run('web', 'starting')], 'starting'],
    [[run('api'), run('web', 'running', 'timeout')], 'partial'],
    [[run('api', 'stopping')], 'stopping'],
    [[run('api', 'failed')], 'failed'],
    [[run('api', 'exited'), run('api', 'failed')], 'not-running'],
  ])('%j is %s', (executions, state) => {
    expect(projectState({ project, configurations, executions })).toBe(state);
  });
  it('is unavailable when the folder is missing', () => {
    expect(projectState({ project: { availabilityStatus: 'missing' }, configurations, executions: [run('api')] })).toBe('unavailable');
  });
});
