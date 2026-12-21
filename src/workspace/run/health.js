import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { execute } from '../core/exec.js';
import { t } from '../core/schema.js';

export const HEALTH_TYPES = ['tcp', 'http', 'command', 'docker', 'process'];

export const healthCheckSchema = t.object({
  type: t.oneOf(HEALTH_TYPES),
  host: t.optional(t.string({ max: 255 }), '127.0.0.1'),
  port: t.optional(t.nullable(t.integer({ min: 1, max: 65_535 })), null),
  url: t.optional(t.nullable(t.string({ max: 2048, pattern: /^https?:\/\//, label: 'must start with http:// or https://' })), null),
  expectedStatus: t.optional(t.nullable(t.integer({ min: 100, max: 599 })), null),
  executable: t.optional(t.nullable(t.string({ max: 4096 })), null),
  arguments: t.optional(t.array(t.string({ max: 16_384 }), { max: 200 }), []),
  expectedExitCode: t.optional(t.integer({ min: 0, max: 255 }), 0),
  container: t.optional(t.nullable(t.string({ max: 255 })), null),
  initialDelay: t.optional(t.integer({ min: 0, max: 600_000 }), 0),
  interval: t.optional(t.integer({ min: 100, max: 300_000 }), 1000),
  timeout: t.optional(t.integer({ min: 100, max: 120_000 }), 3000),
  maxAttempts: t.optional(t.integer({ min: 1, max: 10_000 }), 60),
});

export function healthCheckProblems(check) {
  const missing = { tcp: !check.port && 'a port', http: !check.url && 'a URL', command: !check.executable && 'a command', docker: !check.container && 'a container' }[check.type];
  if (missing) return [`The ${check.type} health check needs ${missing}.`];
  return check.type === 'http' && !URL.canParse(check.url) ? [`The health check address is not valid: ${check.url}`] : [];
}

const result = (healthy, detail) => ({ healthy, detail });

export function connects(port, host = '127.0.0.1', timeout = 1000) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function checkTcp({ host, port, timeout }) {
  const hosts = ['127.0.0.1', 'localhost', ''].includes(host) ? ['127.0.0.1', '::1'] : [host];
  const open = await Promise.all(hosts.map((entry) => connects(port, entry, timeout)));
  return open.includes(true) ? result(true, `Port ${port} accepts connections`) : result(false, `Port ${port} does not accept connections yet`);
}

function checkHttp({ url, expectedStatus, timeout }) {
  return new Promise((resolve) => {
    const client = url.startsWith('https:') ? https : http;
    const request = client.get(url, { headers: { 'user-agent': 'git-workflow-health-check' } }, (response) => {
      response.resume();
      const status = response.statusCode;
      const healthy = expectedStatus ? status === expectedStatus : status < 500;
      resolve(result(healthy, `Answered with status ${status}${expectedStatus && !healthy ? `, expected ${expectedStatus}` : ''}`));
    });
    request.setTimeout(timeout, () => request.destroy(new Error(`no answer within ${timeout} ms`)));
    request.once('error', (error) => resolve(result(false, `No HTTP answer: ${error.code ?? error.message}`)));
  });
}

async function checkCommand({ executable, arguments: args, expectedExitCode, timeout }, { cwd, env }) {
  try {
    const { code, stopped } = await execute(executable, args, { cwd, env, timeout, limit: 1024 * 1024 });
    if (stopped) return result(false, `The command did not finish within ${timeout} ms`);
    return result(code === expectedExitCode, `The command exited with code ${code}`);
  } catch (error) {
    return result(false, `The command could not run: ${error.code ?? error.message}`);
  }
}

async function checkDocker({ container }, { containerHealth }) {
  const state = await containerHealth(container);
  if (!state) return result(false, `The container ${container} does not exist`);
  if (state.health) return result(state.health === 'healthy', `Container health: ${state.health}`);
  return result(state.state === 'running', `Container is ${state.state} and defines no health check`);
}

export async function evaluateHealth(check, context = {}) {
  try {
    return await runCheck(check, context);
  } catch (error) {
    return result(false, `The health check could not run: ${error.message}`);
  }
}

async function runCheck(check, context) {
  if (check.type === 'tcp') return checkTcp(check);
  if (check.type === 'http') return checkHttp(check);
  if (check.type === 'command') return checkCommand(check, context);
  if (check.type === 'docker') return checkDocker(check, context).catch((error) => result(false, error.message));
  return result(context.isAlive?.() ?? false, 'The process is running');
}

export async function waitUntilHealthy(check, context = {}, { signal, timeout = Infinity, onAttempt = () => {} } = {}) {
  const deadline = Date.now() + timeout;
  let last = result(false, 'Not checked yet');
  try {
    if (check.initialDelay) await delay(Math.min(check.initialDelay, timeout), undefined, { signal });
    for (let attempt = 1; attempt <= check.maxAttempts; attempt += 1) {
      signal?.throwIfAborted();
      last = await evaluateHealth(check, context);
      signal?.throwIfAborted();
      onAttempt({ attempt, ...last });
      if (last.healthy) return { status: 'ready', attempts: attempt, detail: last.detail };
      if (Date.now() + check.interval > deadline) return { status: 'timeout', attempts: attempt, detail: last.detail };
      if (attempt < check.maxAttempts) await delay(check.interval, undefined, { signal });
    }
    return { status: 'unhealthy', attempts: check.maxAttempts, detail: last.detail };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled', attempts: 0, detail: last.detail };
    throw error;
  }
}
