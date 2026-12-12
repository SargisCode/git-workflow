import { spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveGitBinary } from '../git/git-client.js';
import { UsageError, WorkflowError } from '../utils/errors.js';

const SCP_LIKE = /^(?<user>[A-Za-z0-9._~-]+@)?(?<host>[A-Za-z0-9.-]+):(?<path>(?!\/\/)[^\s]+)$/;
const ALLOWED_SCHEMES = new Set(['https:', 'http:', 'ssh:', 'git:', 'file:']);
const PHASES = ['Counting objects', 'Compressing objects', 'Receiving objects', 'Resolving deltas', 'Updating files', 'Checking out files', 'Filtering content'];
const STDERR_TAIL = 32 * 1024;

export function parseCloneSource(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) throw new UsageError('Enter the address of the repository to clone.');
  if (/\s/.test(text)) throw new UsageError('A repository address has no spaces.');
  if (text.startsWith('-')) throw new UsageError('That is not a repository address.');
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(text)) throw new UsageError('Remote helpers such as ext:: are not allowed.');
  if (path.isAbsolute(text)) {
    if (!existsSync(text)) throw new UsageError(`There is no folder at ${text}.`);
    return { url: text, kind: 'local', host: null, display: text };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
    let url;
    try {
      url = new URL(text);
    } catch {
      throw new UsageError('That address could not be read.');
    }
    if (!ALLOWED_SCHEMES.has(url.protocol)) throw new UsageError(`Addresses starting with ${url.protocol}// are not supported. Use https://, ssh:// or git@host:path.`);
    if (url.password || (url.username && url.protocol.startsWith('http'))) {
      throw new UsageError('Do not put a user name, password or token in the address.', { hint: 'For GitHub, link your account in Account Settings; for other hosts use SSH or a credential helper.' });
    }
    if (url.protocol !== 'file:' && !url.hostname) throw new UsageError('The address has no host.');
    return { url: text, kind: url.protocol.replace(':', ''), host: url.hostname || null, display: text };
  }
  const scp = SCP_LIKE.exec(text);
  if (scp) return { url: text, kind: 'ssh', host: scp.groups.host, display: text };
  if (/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(text)) {
    const url = `https://github.com/${text.replace(/\.git$/, '')}.git`;
    return { url, kind: 'https', host: 'github.com', display: url };
  }
  throw new UsageError('That does not look like a repository address.', { hint: 'Examples: https://github.com/owner/repo.git, git@github.com:owner/repo.git, or owner/repo for GitHub.' });
}

export function repositoryName(source) {
  const text = (typeof source === 'string' ? source : source?.url ?? '').trim().replace(/[/\\]+$/, '');
  const last = text.split(/[/\\:]/).filter(Boolean).at(-1) ?? '';
  return last.replace(/\.git$/i, '') || 'repository';
}

export function checkFolderName(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value) throw new UsageError('Enter a folder name.');
  if (value === '.' || value === '..' || /[/\\]/.test(value) || value.startsWith('-') || value.includes('\0')) throw new UsageError('Enter a plain folder name, without slashes.');
  if (value.length > 200) throw new UsageError('The folder name is too long.');
  return value;
}

export function parseProgress(line) {
  const match = /^(?:remote: )?([A-Za-z ]+):\s+(\d{1,3})%/.exec(line.trim());
  if (!match) return null;
  const phase = match[1].trim();
  if (!PHASES.includes(phase)) return null;
  const index = PHASES.indexOf(phase);
  return { phase, percent: Math.min(100, Number(match[2])), step: index };
}

export class RepositoryCloner {
  #env;
  #binary;
  #spawn;
  #job = null;

  constructor({ env = process.env, binary, spawnProcess = spawn } = {}) {
    this.#env = env;
    this.#binary = binary || resolveGitBinary(env) || 'git';
    this.#spawn = spawnProcess;
  }

  get status() {
    if (!this.#job) return { running: false };
    const { source, target, progress, started } = this.#job;
    return { running: true, url: source.display, target, phase: progress.phase, percent: progress.percent, step: progress.step, started };
  }

  plan({ url, parent, name }) {
    const source = parseCloneSource(url);
    if (typeof parent !== 'string' || !path.isAbsolute(parent)) throw new UsageError('Choose the folder to clone into.');
    if (!existsSync(parent) || !statSync(parent).isDirectory()) throw new UsageError(`The folder ${parent} does not exist.`);
    const folder = checkFolderName(name ?? repositoryName(source));
    const target = path.join(parent, folder);
    if (existsSync(target) && (!statSync(target).isDirectory() || readdirSync(target).length > 0)) {
      throw new UsageError(`${target} already exists and is not empty.`, { hint: 'Choose another folder name or location.' });
    }
    return { source, target, createdTarget: !existsSync(target) };
  }

  clone({ url, parent, name }) {
    if (this.#job) throw new UsageError('A clone is already running.');
    const plan = this.plan({ url, parent, name });
    const job = { ...plan, progress: { phase: 'Connecting', percent: 0, step: -1 }, started: Date.now(), cancelled: false, child: null };
    this.#job = job;
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.#spawn(this.#binary, ['clone', '--progress', '--', plan.source.url, plan.target], {
          cwd: path.dirname(plan.target),
          env: { ...this.#env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_SSH_COMMAND: this.#env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' },
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        this.#job = null;
        reject(error);
        return;
      }
      job.child = child;
      let tail = '';
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        tail = (tail + text).slice(-STDERR_TAIL);
        for (const line of text.split(/[\r\n]/)) {
          const progress = parseProgress(line);
          if (progress) job.progress = progress;
        }
      });
      child.on('error', (error) => {
        this.#finish(job);
        reject(error.code === 'ENOENT' ? new WorkflowError('Git was not found.') : error);
      });
      child.on('close', (code) => {
        this.#finish(job);
        if (code === 0 && !job.cancelled) {
          resolve({ path: plan.target, url: plan.source.display });
          return;
        }
        this.#cleanUp(job);
        if (job.cancelled) {
          reject(new WorkflowError('The clone was cancelled.', { hint: 'Nothing was left behind.' }));
          return;
        }
        reject(cloneFailure(tail, plan.source));
      });
    });
  }

  cancel() {
    const job = this.#job;
    if (!job) return false;
    job.cancelled = true;
    job.child?.kill('SIGTERM');
    return true;
  }

  #finish(job) {
    if (this.#job === job) this.#job = null;
  }

  #cleanUp(job) {
    if (!existsSync(job.target)) return;
    if (job.createdTarget) rmSync(job.target, { recursive: true, force: true });
    else for (const entry of readdirSync(job.target)) rmSync(path.join(job.target, entry), { recursive: true, force: true });
  }
}

function cloneFailure(stderr, source) {
  const lines = stderr
    .split(/[\r\n]/)
    .map((line) => line.trim())
    .filter((line) => line && !parseProgress(line));
  const detail = lines.filter((line) => /^(fatal|error|remote: error|ERROR)/i.test(line)).at(-1) ?? lines.at(-1) ?? 'git clone failed.';
  const text = detail.replace(/^fatal:\s*/i, '');
  if (/could not read Username|Authentication failed|terminal prompts disabled|403|401/i.test(stderr)) {
    return new WorkflowError(`Access was refused: ${text}`, {
      hint: source.host === 'github.com' ? 'Link GitHub in Account Settings to clone private repositories over https, or use the SSH address.' : 'Use the SSH address, or set up a Git credential helper for this host.',
    });
  }
  if (/Permission denied \(publickey\)|Host key verification failed/i.test(stderr)) {
    return new WorkflowError(`SSH refused the connection: ${text}`, { hint: 'Add your SSH key to the host (and its host key to known_hosts), or use the https address.' });
  }
  if (/not found|does not exist|Repository not found/i.test(stderr)) {
    return new WorkflowError(`The repository was not found: ${text}`, { hint: 'Check the address. Private repositories also answer "not found" when you have no access.' });
  }
  if (/Could not resolve host|unable to access|Connection refused|timed out/i.test(stderr)) {
    return new WorkflowError(`Could not reach the host: ${text}`, { hint: 'Check your network connection and the address.' });
  }
  return new WorkflowError(`Cloning failed: ${text}`);
}
