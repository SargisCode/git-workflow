import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'desktop');
const electron = createRequire(path.join(DESKTOP, 'package.json'))('electron');

const PAGE_HELPERS = `(() => {
  if (window.e2e) return;
  const visible = (node) => node.checkVisibility?.() && node.getClientRects().length > 0;
  const clean = (value) => (value ?? '').replace(/\\s+/g, ' ').trim();
  const scope = () => [...document.querySelectorAll('#overlay-root > *, .popover')].filter(visible).at(-1) ?? document.body;
  const names = (node) => [clean(node.getAttribute('aria-label')), clean(node.textContent), clean(node.title)];
  const find = (name, root = scope(), selector = 'button, summary, [role=tab]') => {
    const nodes = [...root.querySelectorAll(selector)].filter(visible);
    return nodes.find((node) => names(node).includes(name)) ?? nodes.find((node) => names(node).some((value) => value.startsWith(name)));
  };
  const field = (label, root = scope()) => {
    const node = [...root.querySelectorAll('label, .field')].filter(visible).find((entry) => clean(entry.textContent).startsWith(label));
    return node?.querySelector('input, select, textarea') ?? [...root.querySelectorAll('input, select, textarea')].filter(visible).find((entry) => [entry.getAttribute('aria-label'), entry.placeholder].includes(label));
  };
  window.e2e = {
    text: (selector = 'body') => clean([...document.querySelectorAll(selector)].filter(visible).map((node) => node.innerText).join(' ')),
    click: (name, within) => {
      const root = within ? [...document.querySelectorAll(within)].filter(visible).at(-1) : scope();
      const node = root && find(name, root);
      if (!node || node.disabled) return false;
      node.click();
      return true;
    },
    has: (name) => Boolean(find(name)),
    fill: (label, value) => {
      const node = field(label);
      if (!node) return false;
      if (node.type === 'checkbox') { if (node.checked !== value) node.click(); return true; }
      node.focus();
      if (node.tagName === 'SELECT') {
        const option = [...node.options].find((entry) => entry.value === value || clean(entry.textContent).includes(value));
        if (!option) return false;
        node.value = option.value;
      } else node.value = value;
      for (const type of ['input', 'change']) node.dispatchEvent(new Event(type, { bubbles: true }));
      return true;
    },
  };
})()`;

export async function until(check, label = 'the condition', timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let last = null;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}`);
    await delay(60);
  }
}

export class DesktopApp {
  #process;
  #socket;
  #pending = new Map();
  #id = 0;
  output = '';
  exited = false;

  constructor({ dataDir, env = {}, args = [] }) {
    this.dataDir = dataDir;
    this.env = env;
    this.args = args;
  }

  async launch() {
    mkdirSync(this.dataDir, { recursive: true });
    const options = ['--inspect=127.0.0.1:0', '--use-mock-keychain', DESKTOP, `--data-dir=${this.dataDir}`, ...this.args];
    if (process.platform === 'linux') options.unshift('--no-sandbox');
    this.#process = spawn(electron, options, { env: { ...process.env, ...this.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    this.#process.once('exit', (code) => {
      this.exited = true;
      this.exitCode = code;
      for (const { reject } of this.#pending.values()) reject(new Error('The app quit.'));
      this.#pending.clear();
    });
    for (const stream of [this.#process.stdout, this.#process.stderr]) stream.on('data', (chunk) => {
      this.output += chunk;
    });
    const address = await until(() => /ws:\/\/\S+/.exec(this.output)?.[0], 'the inspector');
    this.#socket = new WebSocket(address);
    await new Promise((resolve, reject) => {
      this.#socket.onopen = resolve;
      this.#socket.onerror = () => reject(new Error('The inspector refused the connection.'));
    });
    this.#socket.onmessage = ({ data }) => {
      const { id, result, error } = JSON.parse(data);
      const pending = this.#pending.get(id);
      this.#pending.delete(id);
      if (error) pending?.reject(new Error(error.message));
      else pending?.resolve(result);
    };
    await until(() => this.main("globalThis.electron = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron'); globalThis.problems = []; electron.app.on('web-contents-created', (_e, c) => c.on('console-message', (d) => d.level === 'error' && problems.push(d.message))); true").catch(() => false), 'the Electron API');
    await until(() => this.main('electron.BrowserWindow.getAllWindows().length'), 'the window');
    await this.main("(() => { const [w] = electron.BrowserWindow.getAllWindows(); if (!w.webContents.listenerCount('console-message')) w.webContents.on('console-message', (d) => d.level === 'error' && problems.push(d.message)); return true; })()");
    await until(() => this.page("document.querySelector('#auth') && !document.querySelector('#auth').hidden"), 'the sign-in screen');
    return this;
  }

  async signal(name) {
    this.#socket.close();
    this.#process.kill(name);
    await until(() => this.exited, 'the app to end');
  }

  get command() {
    const options = ['--use-mock-keychain', DESKTOP, `--data-dir=${this.dataDir}`];
    if (process.platform === 'linux') options.unshift('--no-sandbox');
    return { executable: electron, options, env: { ...process.env, ...this.env } };
  }

  get pid() {
    return this.#process.pid;
  }

  async main(expression) {
    const id = (this.#id += 1);
    const answer = new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject }));
    this.#socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true } }));
    const { result, exceptionDetails } = await answer;
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  page(script) {
    return this.main(`electron.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(`${PAGE_HELPERS}; ${script}`)})`);
  }

  ws(operation, args = {}) {
    return this.page(`window.gitWorkflow.workspace.invoke(${JSON.stringify(operation)}, ${JSON.stringify(args)}).then((answer) => { if (!answer.ok) throw new Error(answer.error.message); return answer.value; })`);
  }

  text(selector) {
    return this.page(`e2e.text(${JSON.stringify(selector)})`);
  }

  see(text, selector = 'body', timeout) {
    return until(async () => (text instanceof RegExp ? text.test(await this.text(selector)) : (await this.text(selector)).includes(text)), `“${text}” in ${selector}`, timeout);
  }

  click(name, within = null) {
    return until(() => this.page(`e2e.click(${JSON.stringify(name)}, ${JSON.stringify(within)})`), `the button “${name}”`);
  }

  fill(label, value) {
    return until(() => this.page(`e2e.fill(${JSON.stringify(label)}, ${JSON.stringify(value)})`), `the field “${label}”`);
  }

  async show(view) {
    await this.page(`document.querySelector('.nav-item[data-view="${view}"]').click()`);
    await until(() => this.page(`Boolean(document.querySelector('.ws-${view}')?.checkVisibility())`), `the view ${view}`);
  }

  type(text) {
    return this.main(`electron.BrowserWindow.getAllWindows()[0].webContents.insertText(${JSON.stringify(text)})`);
  }

  press(keyCode, modifiers = []) {
    return this.main(`(() => { const c = electron.BrowserWindow.getAllWindows()[0].webContents; for (const type of ['keyDown', 'keyUp']) c.sendInputEvent({ type, keyCode: ${JSON.stringify(keyCode)}, modifiers: ${JSON.stringify(modifiers)} }); return true; })()`);
  }

  chooseFolder(dir) {
    return this.main(`electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(dir)}] }); true`);
  }

  answerQuit(response) {
    return this.main(`globalThis.quitQuestions = []; electron.dialog.showMessageBox = async (...args) => { quitQuestions.push(args.at(-1).detail); return { response: ${response} }; }; true`);
  }

  errors() {
    return this.main('problems');
  }

  async screenshot(file) {
    const data = await this.main('electron.BrowserWindow.getAllWindows()[0].webContents.capturePage().then((image) => image.toPNG().toString("base64"))');
    writeFileSync(file, Buffer.from(data, 'base64'));
  }

  async signUp(username = 'tester', password = 'Correct-Horse-42-Battery') {
    this.password = password;
    await this.main('electron.BrowserWindow.getAllWindows()[0].setSize(1360, 860); true');
    await this.page(`(() => { const inputs = [...document.querySelectorAll('#auth input')].filter((node) => node.type !== 'checkbox'); const set = (node, value) => { node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); }; set(inputs[0], ${JSON.stringify(username)}); for (const node of inputs.slice(1)) set(node, ${JSON.stringify(password)}); document.querySelector('#auth form')?.requestSubmit() ?? document.querySelector('#auth .btn.primary').click(); })()`);
    await until(() => this.page("document.getElementById('auth').hidden && !document.getElementById('app').hidden"), 'the app to unlock');
  }

  async signIn(password = this.password) {
    await this.page(`(() => { const input = document.querySelector('#auth input[type=password]'); input.value = ${JSON.stringify(password)}; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#auth form')?.requestSubmit() ?? document.querySelector('#auth .btn.primary').click(); })()`);
    await until(() => this.page("document.getElementById('auth').hidden && !document.getElementById('app').hidden"), 'the app to unlock');
  }

  async quit() {
    if (this.exited) return;
    await this.main('setTimeout(() => electron.app.quit(), 300); true').catch(() => {});
    this.#socket.close();
    await until(() => this.exited, 'the app to quit', 30_000);
  }

  kill() {
    if (!this.exited) this.#process.kill('SIGKILL');
  }
}
