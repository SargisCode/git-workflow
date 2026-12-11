import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WorkflowError } from '../utils/errors.js';
import { ConfigFile } from './config-file.js';
import { MODES, formatRepositoryConfig, mergeSettings } from './format.js';
import { WorkflowHome } from './home.js';
import { LayoutDetector } from './layout-detector.js';
import { RepositoryRegistry, mainDirectory, repositoryFileName, repositoryIdentity } from './repositories.js';
import { validateConfig } from './schema.js';

/** GIT_WORKFLOW_MODE for this session; undefined when unset or not recognised. */
export function modeFromEnv(env) {
  const value = (env.GIT_WORKFLOW_MODE ?? '').trim().toLowerCase();
  if (['off', '0', 'false', 'disabled'].includes(value)) return 'off';
  if (['on', 'always', '1', 'true'].includes(value)) return 'on';
  return MODES.includes(value) ? value : undefined;
}

/**
 * @typedef {object} LoadedConfig
 * @property {import('./schema.js').WorkflowConfig} config
 * @property {'file' | 'detected'} source Where the areas come from.
 * @property {string | null} file The repository file, when registered.
 * @property {string | null} globalFile
 * @property {string | null} matchedBy The match line that selected the repository file.
 * @property {'on' | 'configured' | 'off'} mode
 * @property {boolean} configured Whether a repository file matches (registered).
 */

/**
 * Loads, proposes and writes git-workflow configuration. Nothing is read from inside a
 * repository except its layout (to detect areas when none are configured):
 *
 *   ~/.git-workflow/config/global/config        defaults
 *   ~/.git-workflow/config/repositories/*.conf  the file whose "match" fits the repository
 */
export class ConfigLoader {
  #env;
  #home;
  #registry;
  #detector;

  /**
   * @param {{ env?: NodeJS.ProcessEnv, registry?: RepositoryRegistry, detector?: LayoutDetector }} [options]
   */
  constructor({ env = process.env, registry, detector } = {}) {
    this.#env = env;
    this.#home = new WorkflowHome(env);
    this.#registry = registry ?? new RepositoryRegistry({ env });
    this.#detector = detector ?? new LayoutDetector();
  }

  /**
   * The global defaults file, or null when it does not exist.
   * @param {import('../git/git-client.js').GitClient} git
   */
  async loadGlobal(git) {
    const file = this.#home.globalConfigFile;
    if (!existsSync(file)) return null;
    return ConfigFile.read(git, file, 'global');
  }

  /**
   * The effective configuration of a repository.
   * @param {import('../git/repository.js').Repository} repo
   * @returns {Promise<LoadedConfig>}
   */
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

  /**
   * Propose a repository configuration from the repository layout (nothing is written).
   * @param {import('../git/repository.js').Repository} repo
   */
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

  /**
   * Write a proposed repository configuration. Never overwrites: the file is created with
   * the exclusive flag, so an existing file (even one created a moment ago) is kept.
   * @param {{ file: string, text: string }} proposal
   * @returns {string} The file that was written.
   */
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
