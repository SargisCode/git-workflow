import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { installFakeDocker } from '../helpers/fake-docker.js';
import { alive, freePort } from '../helpers/workspace.js';
import { DesktopApp, until } from './app.js';

const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'Prism e2e ')));
const home = path.join(root, 'home');
const bin = path.join(root, 'bin');
const shop = path.join(root, 'shop');
const moved = path.join(root, 'moved shop');
const SERVER = `const [name, port] = process.argv.slice(2);
require('node:http').createServer((_request, response) => response.end('ok')).listen(Number(port), '127.0.0.1', () => console.log(name + ' listens on ' + port));
process.stdin.on('data', (data) => console.log(name + ' heard ' + String(data).trim()));
`;

const label = (service) => ({ 'com.docker.compose.project': 'shop', 'com.docker.compose.service': service });
const config = (service, image) => ({ Image: image, Env: [], Labels: label(service) });
const ports = {};
let docker;
let app;

const open = async () => {
  app = new DesktopApp({ dataDir: path.join(root, 'data'), env: { HOME: home, GIT_WORKFLOW_HOME: path.join(home, 'git-workflow'), SHELL: '/bin/sh', PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  return app.launch();
};

const latest = async (name) => (await app.ws('executions.list')).find((entry) => entry.name === name);
const state = (name, wanted) => until(async () => {
  const entry = await latest(name);
  return entry?.state === wanted && entry;
}, `${name} to be ${wanted}`);
const ready = (name) => until(async () => {
  const entry = await latest(name);
  return entry?.state === 'running' && entry.readiness === 'ready' && entry;
}, `${name} to be ready`);

async function addConfiguration(name, port, { required = true } = {}) {
  await app.show('runs');
  await app.click('New configuration');
  await app.fill('Name', name);
  await app.fill('Command', `node server.js ${name} ${port}`);
  await app.fill('The project needs this', required);
  await app.click('Ports and readiness');
  await app.fill('Expected ports', String(port));
  await app.click('Save');
  await app.see(name, '.ws-runs .ws-list');
}

beforeAll(async () => {
  for (const dir of [home, bin, shop]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(shop, 'package.json'), JSON.stringify({ name: 'shop', scripts: { build: 'node -e 1' }, dependencies: { express: '5.0.0' } }));
  writeFileSync(path.join(shop, 'server.js'), SERVER);
  writeFileSync(path.join(shop, 'compose.yml'), 'services:\n  postgres:\n    image: postgres:17\n  redis:\n    image: redis:7\n');
  execFileSync('git', ['init', '-q', '-b', 'main', shop]);
  docker = installFakeDocker(bin, { containers: [{ name: 'shop-postgres-1', Config: config('postgres', 'postgres:17') }, { name: 'shop-redis-1', Config: config('redis', 'redis:7') }] });
  for (const name of ['backend', 'frontend', 'conflict']) ports[name] = await freePort();
  await open();
  await app.signUp();
});

afterEach(async (context) => {
  if (context.task.result?.state === 'fail' && process.env.E2E_SHOTS) await app.screenshot(path.join(process.env.E2E_SHOTS, `${context.task.name.slice(0, 7)}.png`)).catch(() => {});
});

afterAll(async () => {
  for (const entry of app.exited ? [] : await app.ws('executions.list').catch(() => [])) if (entry.pid && ['running', 'starting'].includes(entry.state)) await app.ws('executions.stop', { id: entry.id }).catch(() => {});
  app.kill();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('Developer Workspace', () => {
  it('E2E-001 registers a project, detects its technology and creates a run configuration', async () => {
    await app.see('Add your first project');
    await app.chooseFolder(shop);
    await app.click('Add project');
    await app.see('Commands to save');
    const found = await app.text('.dialog');
    for (const expected of ['Node.js', 'Express', 'npm', 'Git', 'npm run build', 'compose.yml']) expect(found).toContain(expected);
    await app.click('Register', '.dialog');
    await app.see('Recent runs', '.ws-projects');
    await addConfiguration('backend', ports.backend);
    expect((await app.ws('configurations.list')).map(({ name, executable, arguments: args }) => [name, executable, ...args])).toContainEqual(['backend', 'node', 'server.js', 'backend', String(ports.backend)]);
  });

  it('E2E-002 starts a server, shows its log, restarts and stops it', async () => {
    await app.click('Start backend');
    const first = await ready('backend');
    await app.see(`backend listens on ${ports.backend}`, '.ws-log');
    await app.fill('Send a line to the process', 'hello');
    await app.click('Send');
    await app.see('backend heard hello', '.ws-log');
    expect(await (await fetch(`http://127.0.0.1:${ports.backend}`)).text()).toBe('ok');
    await app.click('Restart', '.ws-run-info');
    const second = await until(async () => {
      const entry = await latest('backend');
      return entry.id !== first.id && entry.readiness === 'ready' && entry;
    }, 'the restarted server');
    expect(alive(first.pid)).toBe(false);
    await app.click('Stop', '.ws-run-info');
    await state('backend', 'stopped');
    expect(alive(second.pid)).toBe(false);
  });

  it('E2E-003 runs the backend and the frontend at the same time', async () => {
    await addConfiguration('frontend', ports.frontend);
    await app.show('projects');
    await app.click('Open shop');
    await app.click('Start project');
    await Promise.all([ready('backend'), ready('frontend')]);
    await app.see('2 running', '.statusbar');
    await app.click('Stop', '.ws-detail-head');
    await app.click('Stop', '.dialog');
    await Promise.all([state('backend', 'stopped'), state('frontend', 'stopped')]);
  });

  it('E2E-004 inspects a container, restarts it and shows its log', async () => {
    await app.show('docker');
    await app.click('Containers', '.page-bar .tabs');
    await app.see('shop-postgres-1', '.table');
    await app.click('Start shop-postgres-1');
    await until(() => docker.stateOf('shop-postgres-1') === 'running', 'the container to run');
    await app.click('shop-postgres-1', '.table');
    await app.see('Restart policy', '.drawer');
    await app.click('Restart', '.drawer-head');
    await until(() => docker.calls().some((call) => call[0] === 'restart'), 'the restart');
    await app.click('Logs', '.drawer .tabs');
    await app.see('ok', '.drawer .ws-log');
    await app.click('Close', '.drawer-head');
    await app.click('Stop shop-postgres-1');
    await until(() => docker.stateOf('shop-postgres-1') === 'exited', 'the container to stop');
  });

  it('E2E-005 starts the databases first, then the backend and the frontend', async () => {
    await app.show('environments');
    await app.click('New environment');
    await app.fill('Name', 'Full stack');
    const component = async (kind, value) => {
      await app.click(kind, '.dialog');
      await until(() => app.page(`(() => { const card = [...document.querySelectorAll('.ws-component')].at(-1); const select = card?.querySelector('select[aria-label="What it starts"]'); const option = [...(select?.options ?? [])].find((entry) => entry.textContent.includes(${JSON.stringify(value)})); if (!option) return false; select.value = option.value; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`), `the choice ${value}`);
    };
    const after = (index, name) => until(() => app.page(`(() => { const select = [...document.querySelectorAll('.ws-component')][${index}].querySelector('select[aria-label="Wait for"]'); const option = [...select.options].find((entry) => entry.textContent.includes(${JSON.stringify(name)})); if (!option) return false; select.value = option.value; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`), `the dependency on ${name}`);
    await component('Docker Compose', 'compose.yml');
    await component('Run configuration', 'backend');
    await component('Run configuration', 'frontend');
    await after(1, 'compose.yml');
    await after(2, 'backend');
    await app.click('Save', '.dialog');
    await app.see('Full stack', '.ws-detail');
    await app.click('Start', '.ws-detail-head');
    await Promise.all([ready('backend'), ready('frontend')]);
    await app.see('Ready', '.ws-detail-head');
    for (const name of ['shop-postgres-1', 'shop-redis-1']) expect(docker.stateOf(name)).toBe('running');
    const [backend, frontend] = await Promise.all([latest('backend'), latest('frontend')]);
    expect(frontend.startedAt).toBeGreaterThan(backend.startedAt);
    await app.click('Stop', '.ws-detail-head');
    await app.see('Stopped', '.ws-detail-head');
    for (const name of ['shop-postgres-1', 'shop-redis-1']) expect(docker.stateOf(name)).toBe('exited');
    expect(docker.calls().some((call) => call.includes('down'))).toBe(false);
  });

  it('E2E-006 explains which process holds an occupied port', async () => {
    const server = http.createServer();
    await new Promise((resolve) => server.listen(ports.conflict, '127.0.0.1', resolve));
    try {
      await addConfiguration('conflict', ports.conflict, { required: false });
      await app.click('Start conflict');
      await app.see(String(ports.conflict), '.ws-conflicts');
      expect(await app.text('.ws-conflicts')).toContain(String(process.pid));
      await app.click('Close', '.dialog');
      expect(await latest('conflict')).toBeUndefined();
      expect(server.listening).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('runs commands in a split terminal and keeps them while the app is locked', async () => {
    await app.show('terminal');
    await app.click('New terminal', '.ws-term-bar');
    const [session] = await until(async () => {
      const list = await app.ws('terminals.list');
      return list.length && list;
    }, 'the terminal');
    await until(() => app.page("document.activeElement?.classList.contains('xterm-helper-textarea')"), 'the terminal to have the focus');
    await app.type('echo "sum $((40+2))"');
    await app.press('Enter');
    await app.see('sum 42', '.xterm-rows');
    await app.click('Split to the right');
    await until(async () => (await app.ws('terminals.list')).length === 2, 'the second terminal');
    await app.page("window.gitWorkflow.invoke('auth.lock')");
    await until(() => app.page("!document.getElementById('auth').hidden"), 'the lock screen');
    expect(await app.page("window.gitWorkflow.workspace.invoke('terminals.list', {}).then((answer) => answer.ok)")).toBe(false);
    expect(await app.page("document.querySelectorAll('.xterm, .ws').length")).toBe(0);
    await app.signIn();
    await app.see('sum 42', '.xterm-rows');
    for (const { id } of await app.ws('terminals.list')) await app.ws('terminals.close', { id });
    expect(session.status).toBe('active');
  });

  it('E2E-007 keeps the configuration and reconciles executions after a restart', async () => {
    await app.ws('settings.update', { category: 'processes', changes: { shutdownPolicy: 'keep' } });
    const backend = (await app.ws('configurations.list')).find((entry) => entry.name === 'backend');
    await app.ws('executions.start', { configurationId: backend.id });
    const kept = await ready('backend');
    await app.answerQuit(0);
    await app.quit();
    expect(alive(kept.pid)).toBe(true);
    await open();
    await app.signIn('Correct-Horse-42-Battery');
    await app.see('1 running', '.statusbar');
    expect(await latest('backend')).toMatchObject({ id: kept.id, pid: kept.pid, state: 'running' });
    expect((await app.ws('configurations.list')).map(({ name }) => name).sort()).toEqual(['backend', 'conflict', 'frontend']);
    await app.show('runs');
    await app.click('Stop', '.ws-run-info');
    await state('backend', 'stopped');
    expect(alive(kept.pid)).toBe(false);
  });

  it('E2E-008 asks before it quits and then stops what must stop', async () => {
    await app.ws('settings.update', { category: 'processes', changes: { shutdownPolicy: 'stop' } });
    const configurations = await app.ws('configurations.list');
    const named = (name) => configurations.find((entry) => entry.name === name);
    await app.ws('configurations.update', { id: named('frontend').id, changes: { shutdownPolicy: 'keep' } });
    for (const name of ['backend', 'frontend']) await app.ws('executions.start', { configurationId: named(name).id });
    const [stops, keeps] = await Promise.all([ready('backend'), ready('frontend')]);
    await app.answerQuit(1);
    await app.main('electron.app.quit(); true');
    await until(() => app.main('quitQuestions.length'), 'the question');
    expect((await app.main('quitQuestions'))[0]).toMatch(/stopped: backend[^]*background: frontend/);
    expect(alive(stops.pid)).toBe(true);
    await app.answerQuit(0);
    await app.quit();
    expect(alive(stops.pid)).toBe(false);
    expect(alive(keeps.pid)).toBe(true);
    await open();
    await app.signIn('Correct-Horse-42-Battery');
    await app.ws('executions.stop', { id: keeps.id });
    await state('frontend', 'stopped');
  });

  it('opens only once, so a second start leaves the first alone', async () => {
    const configurations = await app.ws('configurations.list');
    const { id } = await app.ws('executions.start', { configurationId: configurations.find((entry) => entry.name === 'backend').id });
    const backend = await ready('backend');
    const second = spawnSync(app.command.executable, app.command.options, { env: app.command.env, encoding: 'utf8', timeout: 20_000 });
    expect(second).toMatchObject({ status: 0, stdout: expect.stringContaining('already open') });
    expect(alive(backend.pid)).toBe(true);
    expect(await app.ws('executions.get', { id })).toMatchObject({ state: 'running' });
    await app.ws('executions.stop', { id });
    const repository = path.join(root, 'second-repository');
    execFileSync('git', ['init', '-q', repository]);
    spawnSync(app.command.executable, [...app.command.options, '--repo=second-repository'], { env: app.command.env, cwd: root, encoding: 'utf8', timeout: 20_000 });
    await app.see('second-repository', '#repo-switcher');
    await app.show('runs');
  });

  it('stops what must stop when the system ends it, without a question', async () => {
    await app.show('runs');
    const configurations = await app.ws('configurations.list');
    await app.ws('executions.start', { configurationId: configurations.find((entry) => entry.name === 'backend').id });
    const backend = await ready('backend');
    await app.signal('SIGTERM');
    expect(alive(backend.pid)).toBe(false);
    await open();
    await app.signIn('Correct-Horse-42-Battery');
  });

  it('E2E-009 notices a moved project and accepts its new location', async () => {
    renameSync(shop, moved);
    const [project] = await app.ws('projects.list');
    await app.ws('projects.revalidate', { id: project.id });
    await app.show('projects');
    await app.click('Open shop');
    await app.see('This folder no longer exists');
    await app.chooseFolder(moved);
    await app.click('Locate…');
    await until(async () => (await app.ws('projects.list'))[0].path === moved, 'the new location');
    await app.click('Start project');
    expect((await ready('backend')).workingDirectory).toBe(moved);
    await app.ws('executions.stopAll', { projectId: project.id });
  });

  it('filters projects by technology, marks a favorite and switches to the list', async () => {
    const page = (code) => until(() => app.page(code), code);
    await app.show('projects');
    await app.click('Add shop to favorites');
    await page("document.querySelector('.project-card .star').getAttribute('aria-pressed') === 'true'");
    expect((await app.ws('projects.list'))[0].isFavorite).toBe(true);
    await app.page("[...document.querySelectorAll('.chip')].find((chip) => chip.textContent.startsWith('Express')).click()");
    await page("document.querySelector('.chip[aria-pressed=true]').textContent.startsWith('Express') && document.querySelectorAll('.project-card').length === 1");
    await app.click('List');
    await page("Boolean(document.querySelector('.project-cards.list'))");
    await app.click('Cards');
    await page("Boolean(document.querySelector('.project-cards.grid'))");
  });

  it('filters containers with the Docker tiles', async () => {
    const rows = "document.querySelectorAll('.ws-docker tbody tr:not(.group-row)').length";
    await app.show('docker');
    await until(async () => (await app.page(rows)) === 2, 'both containers');
    await app.click('Show only running containers');
    await until(async () => (await app.page(rows)) === 0, 'no running container');
    await app.click('Show only running containers');
    await until(async () => (await app.page(rows)) === 2, 'both containers again');
  });

  it('opens the project in Git and leaves its files alone', async () => {
    await app.show('projects');
    await app.click('Open shop');
    await app.click('Git', '.hub .tabs');
    await app.click('Open in Git');
    await app.see('Changes', '#repo-nav');
    await app.see('server.js', '#view');
    expect(readFileSync(path.join(moved, 'server.js'), 'utf8')).toBe(SERVER);
    expect(await app.errors()).toEqual([]);
  });

  it('commits one component, keeps the other staged and clears the message', async () => {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', ...args], { cwd: moved, encoding: 'utf8' }).trim();
    git('config', 'user.name', 'Demo');
    git('config', 'user.email', 'demo@example.com');
    for (const name of ['backend', 'frontend']) {
      mkdirSync(path.join(moved, name));
      writeFileSync(path.join(moved, name, 'package.json'), JSON.stringify({ name }));
    }
    git('add', '.');
    git('commit', '-qm', 'feat: first commit');
    for (const name of ['backend', 'frontend']) writeFileSync(path.join(moved, name, 'index.js'), 'export default 1;\n');
    git('add', '.');
    writeFileSync(path.join(moved, 'notes.txt'), 'new\n');
    await app.click('Refresh', '.header');
    await app.page(`document.querySelector('.nav-item[data-view="changes"]').click()`);
    await app.see('notes.txt', '.changes-left');
    await app.page("document.querySelector('.category[data-category=staged]').click()");
    await until(() => app.page("document.querySelectorAll('.changes-left .file-row').length === 2 && !document.querySelector('.changes-left').textContent.includes('notes.txt')"), 'only the staged files');
    await app.page("document.querySelector('.category[data-category=untracked]').click()");
    await until(() => app.page("document.querySelector('.changes-left .stage-toggle').getAttribute('aria-checked') === 'false'"), 'the untracked file');
    await app.see('Register this repository before you commit', '.commit-box');
    await app.fill('What does it do? e.g. add the login form', 'add the first module');
    expect(await app.page("document.querySelector('.commit-button').disabled")).toBe(true);
    await app.click('Register', '.commit-box');
    await app.click('Commit 1 file of backend', '.commit-box');
    await until(() => git('log', '-1', '--format=%s').includes('add the first module'), 'the commit');
    expect(git('show', '--name-only', '--format=', 'HEAD')).toBe('backend/index.js');
    expect(git('diff', '--cached', '--name-only')).toBe('frontend/index.js');
    await until(() => app.page("document.querySelector('.commit-button').textContent.startsWith('Commit 1 file to') && document.querySelector('.summary-input').value === ''"), 'an empty message for the next component');
    expect(await app.errors()).toEqual([]);
  });
});
