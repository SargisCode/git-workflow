import { spawn } from 'node:child_process';
import { findAllOnPath } from '../git/git-client.js';
import { MIN_GIT_VERSION, parseGitVersion, versionAtLeast } from '../git/repository.js';
import { GitNotFoundError, MissingDependencyError, UnsupportedGitError, WorkflowError } from '../utils/errors.js';

export const GIT_FEATURES = Object.freeze({
  'ssh-signing': { version: [2, 34, 0], label: 'SSH commit signing' },
  'worktree-porcelain-z': { version: [2, 36, 0], label: 'Reading worktrees with NUL separators' },
  'rebase-update-refs': { version: [2, 38, 0], label: 'Updating stacked branches during rebase' },
  'merge-tree-write-tree': { version: [2, 38, 0], label: 'Conflict prediction without touching the working tree' },
});

const TOOL_HINTS = {
  lfs: 'Install Git LFS (https://git-lfs.com) and run "git lfs install" once.',
  gpg: 'Install GnuPG (macOS: "brew install gnupg"; Windows: Gpg4win; Linux: your distribution package "gnupg") or set gpg.program.',
  ssh: 'Install OpenSSH (it provides ssh-keygen) or set gpg.ssh.program.',
};

const PROBE_TIMEOUT = 10_000;

function probe(binary, args, env) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const chunks = [];
    const timer = setTimeout(() => child.kill(), PROBE_TIMEOUT);
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, text: Buffer.concat(chunks).toString('utf8').trim() });
    });
  });
}

const firstLine = (text) => text.split('\n')[0].trim();

async function configured(git, key, fallback) {
  const result = await git.run(['config', '--get', key]).catch(() => null);
  return result?.code === 0 && result.stdout.trim() ? result.stdout.trim() : fallback;
}

export class GitCapabilities {
  binary;
  version;
  versionText;
  platform;
  tools;

  constructor({ binary, version, versionText, platform, tools }) {
    Object.assign(this, { binary, version, versionText, platform, tools });
  }

  static async probe(git, { platform = process.platform } = {}) {
    const result = await git.run(['--version']).catch((error) => {
      if (error instanceof GitNotFoundError) throw error;
      throw new WorkflowError(`Could not run Git (${git.binary}): ${error.message}`);
    });
    const version = parseGitVersion(result.stdout);
    if (result.code !== 0 || !version) throw new WorkflowError(`Could not determine the Git version (${git.binary} --version).`);
    if (!versionAtLeast(version, MIN_GIT_VERSION)) throw new UnsupportedGitError('git-workflow', MIN_GIT_VERSION.join('.'));

    const lfs = await git.run(['lfs', 'version']).catch(() => null);
    const gpgProgram = await configured(git, 'gpg.program', 'gpg');
    const sshProgram = await configured(git, 'gpg.ssh.program', 'ssh-keygen');
    const [gpg, ssh] = await Promise.all([
      GitCapabilities.#tool(gpgProgram, ['--version'], git.env, platform),
      GitCapabilities.#tool(sshProgram, ['-V'], git.env, platform, true),
    ]);
    return new GitCapabilities({
      binary: git.binary,
      version,
      versionText: version.join('.'),
      platform,
      tools: {
        lfs: lfs?.code === 0 ? { available: true, version: firstLine(lfs.stdout), program: 'git-lfs' } : { available: false, version: null, program: 'git-lfs' },
        gpg: { ...gpg, program: gpgProgram },
        ssh: { ...ssh, program: sshProgram },
      },
    });
  }

  static async #tool(program, args, env, platform, presenceOnly = false) {
    const onPath = program.includes('/') || program.includes('\\') ? [program] : findAllOnPath(program, env, platform);
    if (!onPath.length) return { available: false, version: null };
    const result = await probe(onPath[0], args, env);
    if (!result) return { available: false, version: null };
    if (!presenceOnly && result.code !== 0) return { available: false, version: null };
    return { available: true, version: result.text ? firstLine(result.text) : null };
  }

  supports(feature) {
    const entry = GIT_FEATURES[feature];
    if (!entry) throw new WorkflowError(`Unknown Git feature "${feature}".`);
    return versionAtLeast(this.version, entry.version);
  }

  require(feature) {
    if (!this.supports(feature)) {
      const entry = GIT_FEATURES[feature];
      throw new UnsupportedGitError(entry.label, entry.version.join('.'));
    }
  }

  hasTool(tool) {
    return Boolean(this.tools[tool]?.available);
  }

  requireTool(tool) {
    if (!this.hasTool(tool)) throw new MissingDependencyError(this.tools[tool]?.program ?? tool, { hint: TOOL_HINTS[tool] });
  }

  toJSON() {
    return {
      binary: this.binary,
      version: this.versionText,
      platform: this.platform,
      tools: this.tools,
      features: Object.fromEntries(Object.entries(GIT_FEATURES).map(([name, entry]) => [name, { label: entry.label, requires: entry.version.join('.'), supported: this.supports(name) }])),
    };
  }
}
