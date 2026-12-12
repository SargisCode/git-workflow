import { Action } from './action.js';
import { ExitCode, UsageError } from '../utils/errors.js';
import { pathMatches, toRepoPath } from '../workflow/selection.js';
import { StagingStore } from '../staging/isolated.js';
import { ComponentRouter } from '../staging/router.js';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function requireIsolated(config) {
  if (config.staging?.mode !== 'isolated') {
    throw new UsageError('Isolated staging areas are not enabled for this repository.', {
      hint: 'Enable them in the repository registration: staging.mode = isolated.',
    });
  }
}

async function stagedPerArea(repo, config) {
  const { areas } = await new StagingStore(repo).list(config);
  return areas.map((entry) => ({ name: entry.name, files: entry.files.map((file) => file.path.text) }));
}

export class StageAction extends Action {
  static id = 'stage';
  static requiresRegistration = true;

  async run({ repo, config, logger }, options = {}) {
    requireIsolated(config);
    const inputs = options.paths ?? [];
    if (inputs.length === 0) {
      throw new UsageError('Name the paths to stage.', {
        hint: 'Use "." for every changed file (each goes to its own component).',
      });
    }
    const paths = inputs.map((entry) => toRepoPath(repo, entry));
    const groups = await new ComponentRouter(repo, config).route(paths, {
      to: options.to,
      staged: await stagedPerArea(repo, config),
    });
    if (groups.size === 0) {
      logger.info(`No changes in ${inputs.join(', ')}. Nothing was staged.`);
      return ExitCode.OK;
    }
    for (const [name, files] of groups) {
      await new StagingStore(repo).stage(name, files);
      logger.success(`${name}: staged ${plural(files.length, 'file')}`);
      for (const file of files.slice(0, 10)) logger.log(`    ${file}`);
      if (files.length > 10) logger.log(`    … and ${files.length - 10} more`);
    }
    logger.hint('Other staging areas were not touched.');
    return ExitCode.OK;
  }
}

export class UnstageAction extends Action {
  static id = 'unstage';
  static requiresRegistration = true;

  async run({ repo, config, logger }, options = {}) {
    requireIsolated(config);
    const only = options.areas ?? [];
    const inputs = options.paths ?? [];
    if (inputs.length === 0 && only.length === 0) {
      throw new UsageError('Name the paths or the component to unstage.');
    }
    const { areas } = await new StagingStore(repo).list(config);
    for (const name of only) {
      if (!areas.some((entry) => entry.name === name)) {
        throw new UsageError(`Unknown component "${name}".`);
      }
    }
    const targets = areas.filter((entry) => only.length === 0 || only.includes(entry.name));
    if (inputs.length === 0) {
      for (const entry of targets) {
        await new StagingStore(repo).unstage(entry.name, null);
        logger.success(`${entry.name}: staging area cleared (the working tree was not changed).`);
      }
      return ExitCode.OK;
    }
    const paths = inputs.map((entry) => toRepoPath(repo, entry));
    let total = 0;
    for (const entry of targets) {
      const known = [
        ...entry.files.flatMap((file) => [file.path.text, ...(file.originalPath ? [file.originalPath.text] : [])]),
        ...entry.conflicts.map((conflict) => conflict.path),
      ];
      const hits = [...new Set(known.filter((file) => paths.some((wanted) => pathMatches(file, wanted))))];
      if (hits.length === 0) continue;
      await new StagingStore(repo).unstage(entry.name, hits);
      total += hits.length;
      logger.success(`${entry.name}: unstaged ${plural(hits.length, 'file')}`);
    }
    if (total === 0) logger.info('Nothing matching was staged in the selected staging areas.');
    return ExitCode.OK;
  }
}
