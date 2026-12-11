import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WorkflowError } from '../utils/errors.js';
import { ConfigFile } from './config-file.js';
import { MODES, formatRepositoryConfig, mergeSettings } from './format.js';
import { WorkflowHome } from './home.js';
import { LayoutDetector } from './layout-detector.js';
import { RepositoryRegistry, mainDirectory, repositoryFileName, repositoryIdentity } from './repositories.js';
import { validateConfig } from './schema.js';

export function modeFromEnv(env) {
  const value = (env.GIT_WORKFLOW_MODE ?? '').trim().toLowerCase();
  if (['off', '0', 'false', 'disabled'].includes(value)) return 'off';
  if (['on', 'always', '1', 'true'].includes(value)) return 'on';
  return MODES.includes(value) ? value : undefined;
}

export class ConfigLoader {
  #env;
  #home;
  #registry;
  #detector;

  constructor({ env = process.env, registry, detector } = {}) {
    this.#env = env;
    this.#home = new WorkflowHome(env);
    this.#registry = registry ?? new RepositoryRegistry({ env });
    this.#detector = detector ?? new LayoutDetector();
  }

  async loadGlobal(git) {
    const file = this.#home.globalConfigFile;
    if (!existsSync(file)) return null;
    return ConfigFile.read(git, file, 'global');
  }

  async load(repo) {
    const global = await this.loadGlobal(repo.git);
    const match = await this.#registry.find(repo);
    const settings = mergeSettings(global?.settings ?? {}, match?.settings ?? {});
    if (!match?.hasAreas) settings.areas = this.#detector.detect(repo.root).areas;
    const config = validateConfig(settings, { source: match ? this.#home.display(match.file) : 'configuration' });
    return {
      config,
      source: match?.hasAreas ? 'file' : 'detected',
      file: match?.file ?? null,
      globalFile: global?.file ?? null,
      matchedBy: match?.matchedBy ?? null,
      mode: modeFromEnv(this.#env) ?? match?.mode ?? global?.mode ?? 'configured',
      configured: Boolean(match),
    };
  }

  async propose(repo) {
    const detected = this.#detector.detect(repo.root);
    const identity = await repositoryIdentity(repo);
    const matches = [`path:${this.#home.display(mainDirectory(repo))}`];
    const remote = identity.remotes.get('origin') ?? [...identity.remotes.values()][0];
    if (remote) matches.push(`remote:${remote}`);
    const settings = { areas: detected.areas };
    return {
      file: path.join(this.#registry.directory, repositoryFileName(repo)),
      matches,
      settings,
      text: formatRepositoryConfig({
        matches,
        settings,
        comment:
          'git-workflow repository configuration.\n' +
          'Commit types and preferences default to ~/.git-workflow/config/global/config;\n' +
          'add [commit], [push], [state] or [workflow] sections here to override them.',
      }),
    };
  }

  static write(proposal) {
    mkdirSync(path.dirname(proposal.file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(proposal.file, proposal.text, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new WorkflowError(`${proposal.file} already exists; it was left unchanged.`, {
          hint: 'Edit it directly, then run "git-workflow config" to check it.',
        });
      }
      throw error;
    }
    return proposal.file;
  }
}
