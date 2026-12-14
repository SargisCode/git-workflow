import path from 'node:path';
import { UsageError } from '../utils/errors.js';
import { folderSize } from './lfs.js';

const SAMPLE = 50;

export function parseCountObjects(output) {
  const values = {};
  for (const line of output.split('\n')) {
    const match = /^([a-z-]+): (\d+)$/.exec(line.trim());
    if (match) values[match[1]] = Number(match[2]);
  }
  return {
    looseObjects: values.count ?? 0,
    looseBytes: (values.size ?? 0) * 1024,
    packedObjects: values['in-pack'] ?? 0,
    packs: values.packs ?? 0,
    packBytes: (values['size-pack'] ?? 0) * 1024,
    prunePackable: values['prune-packable'] ?? 0,
    garbage: values.garbage ?? 0,
    garbageBytes: (values['size-garbage'] ?? 0) * 1024,
  };
}

export function parseFsck(stdout, stderr) {
  const counts = {};
  const samples = {};
  const problems = [];
  for (const line of `${stdout}\n${stderr}`.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    const match = /^(dangling|unreachable|missing) (commit|tree|blob|tag) ([0-9a-f]{7,64})/.exec(text);
    if (match) {
      const key = `${match[1]} ${match[2]}`;
      counts[key] = (counts[key] ?? 0) + 1;
      (samples[key] ??= []).length < SAMPLE && samples[key].push(match[3]);
      if (match[1] === 'missing') problems.push(text);
      continue;
    }
    if (/^(notice|Checking|warning: reflog)/i.test(text)) continue;
    problems.push(text);
  }
  return { counts, samples, problems: problems.slice(0, 200), problemsTotal: problems.length };
}

export class DiagnosticsService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #commonDir() {
    return path.normalize((await this.#git.output(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
  }

  async summary() {
    const objects = parseCountObjects(await this.#git.output(['count-objects', '-v']));
    const gitDir = await this.#commonDir();
    const metadata = folderSize(gitDir);
    const refs = (await this.#git.output(['for-each-ref', '--format=%(refname)'])).split('\n').filter(Boolean);
    const gone = (await this.#git.output(['for-each-ref', '--format=%(refname:short)%00%(upstream:short)%00%(upstream:track)', 'refs/heads'], { trim: false }))
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\0'))
      .filter(([, upstream, track]) => upstream && track === '[gone]')
      .map(([branch, upstream]) => ({ branch, upstream }));
    return {
      gitDir,
      metadata,
      objects,
      refs: { total: refs.length, branches: refs.filter((ref) => ref.startsWith('refs/heads/')).length, remote: refs.filter((ref) => ref.startsWith('refs/remotes/')).length, tags: refs.filter((ref) => ref.startsWith('refs/tags/')).length },
      goneUpstreams: gone,
    };
  }

  async fsck() {
    const result = await this.#git.run(['fsck', '--no-progress', '--unreachable', '--no-reflogs']);
    const parsed = parseFsck(result.stdout, result.stderr);
    return { ok: result.code === 0 && parsed.problemsTotal === 0, code: result.code, ...parsed };
  }

  async staleRemoteRefs() {
    const remotes = (await this.#git.output(['remote'])).split('\n').filter(Boolean);
    const stale = [];
    const errors = [];
    for (const remote of remotes) {
      const result = await this.#git.run(['remote', 'prune', '--dry-run', remote]);
      if (result.code !== 0) {
        errors.push({ remote, message: result.stderr.trim().split('\n').pop() ?? `exit ${result.code}` });
        continue;
      }
      for (const line of result.stdout.split('\n')) {
        const match = /\[would prune\] (.+)$/.exec(line.trim());
        if (match) stale.push({ remote, ref: match[1] });
      }
    }
    return { stale, errors };
  }

  async pruneRemote({ remote } = {}) {
    const remotes = (await this.#git.output(['remote'])).split('\n').filter(Boolean);
    if (!remotes.includes(remote)) throw new UsageError('Choose one of the remotes of this repository.');
    const result = await this.#git.run(['remote', 'prune', remote]);
    if (result.code !== 0) throw new UsageError(`Git could not clean up ${remote}: ${result.stderr.trim().split('\n').pop()}`);
    return remote;
  }

  async gc() {
    const before = await this.summary();
    const result = await this.#git.run(['gc', '--quiet']);
    if (result.code !== 0) throw new UsageError(`Git could not clean up the repository: ${result.stderr.trim().split('\n').pop() ?? `exit ${result.code}`}`);
    const after = await this.summary();
    return { before: before.metadata.bytes, after: after.metadata.bytes };
  }
}
