import { Command } from '../cli/command.js';
import { ExitCode, UsageError } from '../utils/errors.js';
import { pathMatches, toRepoPath } from '../workflow/selection.js';
import { StagingStore } from '../staging/isolated.js';
import { ComponentRouter } from '../staging/router.js';

/**
 * Commands for isolated (per-component) staging areas:
 *
 *   git-workflow stage [-p] [--to <component>] <path>...   (also: "git add <path>" in the shell)
 *   git-workflow unstage [--area <component>] [<path>...]
 *   git-workflow staged [<component>] [--diff | --stat] [--json]
 */

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Isolated staging must be switched on for the repository. */
export function requireIsolated(config) {
  if (config.staging?.mode !== 'isolated') {
    throw new UsageError('Isolated staging areas are not enabled for this repository.', {
      hint: 'Enable them with: git-workflow repo update --set staging.mode=isolated',
    });
  }
}

async function stagedPerArea(repo, config) {
  const { areas } = await new StagingStore(repo).list(config);
  return areas.map((entry) => ({ name: entry.name, files: entry.files.map((file) => file.path.text) }));
}

export class StageCommand extends Command {
  static id = 'stage';
  static changesRepository = true;
  static requiresRegistration = true;

  /**
   * Stage paths into their component staging areas.
   * @param {import('../cli/command.js').CommandContext} context
   * @param {{ paths?: string[], to?: string, patch?: boolean }} options
   */
  async run({ repo, config, logger }, options = {}) {
    requireIsolated(config);
    const inputs = options.paths ?? [];
    if (inputs.length === 0) {
      throw new UsageError('Name what to stage: git-workflow stage <path>...', {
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
      await new StagingStore(repo).stage(name, files, { patch: Boolean(options.patch) });
      logger.success(`${name}: ${options.patch ? `chose hunks in ${plural(files.length, 'file')}` : `staged ${plural(files.length, 'file')}`}`);
      for (const file of files.slice(0, 10)) logger.log(`    ${file}`);
      if (files.length > 10) logger.log(`    … and ${files.length - 10} more`);
    }
    logger.hint('Other staging areas were not touched. Review: git-workflow staged · commit: git commit');
    return ExitCode.OK;
  }
}

export class UnstageCommand extends Command {
  static id = 'unstage';
  static changesRepository = true;
  static requiresRegistration = true;

  /**
   * Unstage paths from component staging areas (working tree untouched), or clear an area.
   * @param {import('../cli/command.js').CommandContext} context
   * @param {{ paths?: string[], areas?: string[] }} options
   */
  async run({ repo, config, logger }, options = {}) {
    requireIsolated(config);
    const only = options.areas ?? [];
    const inputs = options.paths ?? [];
    if (inputs.length === 0 && only.length === 0) {
      throw new UsageError('Name what to unstage: git-workflow unstage <path>... or --area <component>');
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
      // Staged files plus conflicting paths (so an out-of-date area can always be fixed).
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

export class StagedCommand extends Command {
  static id = 'staged';
  static requiresRegistration = true;

  /**
   * Inspect the staging areas.
   * @param {import('../cli/command.js').CommandContext} context
   * @param {{ target?: string, diff?: boolean, stat?: boolean, json?: boolean }} options
   */
  async run({ repo, config, logger, services }, options = {}) {
    requireIsolated(config);
    const { head, areas } = await new StagingStore(repo).list(config);
    const shared = (await repo.git.output(['diff', '--cached', '--name-only', '-z'], { trim: false }))
      .split('\0')
      .filter(Boolean);

    if (options.target === undefined) {
      if (options.json) {
        logger.log(
          JSON.stringify(
            {
              head: head.commit,
              areas: areas.map((entry) => ({
                name: entry.name,
                configured: Boolean(entry.area),
                files: entry.files.map((file) => ({ status: file.status, path: file.path.text, from: file.originalPath?.text })),
                conflicts: entry.conflicts.map((conflict) => conflict.path),
                error: entry.error,
                indexFile: entry.indexFile,
              })),
              sharedIndex: shared,
            },
            null,
            2,
          ),
        );
        return ExitCode.OK;
      }
      logger.log('Staging areas:');
      logger.log('');
      const width = Math.max(8, ...areas.map((entry) => entry.name.length));
      for (const entry of areas) {
        const state = entry.error
          ? `UNREADABLE: ${entry.error.split('\n')[0]}`
          : entry.conflicts.length
          ? `OUT OF DATE: HEAD changed ${plural(entry.conflicts.length, 'staged path')}`
          : entry.files.length
            ? `${plural(entry.files.length, 'staged file')}`
            : 'no staged changes';
        logger.log(`  ${entry.name.padEnd(width)}  ${state}${entry.area ? '' : '  (component no longer configured)'}`);
      }
      if (shared.length) {
        logger.log('');
        logger.warn(`Git's shared index also has ${plural(shared.length, 'staged file')} (from native "command git add"); "git commit" does not include them.`);
      }
      logger.log('');
      logger.hint('Details: git-workflow staged <component> [--diff]');
      return ExitCode.OK;
    }

    const entry = areas.find((candidate) => candidate.name === options.target);
    if (!entry) throw new UsageError(`Unknown component "${options.target}".`);
    if (entry.error) {
      logger.error(entry.error);
      logger.hint(`Index file (kept): ${entry.indexFile}`);
      return ExitCode.ERROR;
    }
    if (entry.conflicts.length) {
      logger.warn(`"${entry.name}" is out of date with HEAD for: ${entry.conflicts.map((c) => c.path).join(', ')}`);
      logger.hint(`Fix: git-workflow unstage --area ${entry.name} <path>, then stage again.`);
      return ExitCode.ERROR;
    }
    if (options.json) {
      logger.log(JSON.stringify({ name: entry.name, indexFile: entry.indexFile, files: entry.files.map((f) => ({ status: f.status, path: f.path.text })) }, null, 2));
      return ExitCode.OK;
    }
    if (entry.files.length === 0) {
      logger.info(`Nothing is staged in "${entry.name}".`);
      return ExitCode.OK;
    }
    if (options.diff || options.stat) {
      logger.log((await new StagingStore(repo).diff(entry.name, head, { stat: Boolean(options.stat) })).trimEnd());
      return ExitCode.OK;
    }
    logger.log(`Staged in "${entry.name}" (${plural(entry.files.length, 'file')}):`);
    for (const file of await new StagingStore(repo).stagedFiles(entry.name, head)) {
      logger.log(`  ${file.status.padEnd(2)} ${file.originalPath ? `${file.originalPath.text} → ` : ''}${file.path.text}`);
    }
    logger.log('');
    logger.log(`Index file: ${services.home.display(entry.indexFile)}`);
    logger.hint(`Full diff: git-workflow staged ${entry.name} --diff`);
    return ExitCode.OK;
  }
}


/**
 * Arguments of "git add ..." in a repository with isolated staging areas. Only forms that
 * can be honoured per component are accepted; anything else (-A, -u, -i, --intent-to-add,
 * ...) is refused rather than silently staged into Git's shared index.
 * @param {string[]} args arguments after "add"
 */
export function parseShellAdd(args) {
  const paths = [];
  let patch = false;
  let to;
  let literal = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (literal) paths.push(arg);
    else if (arg === '--') literal = true;
    else if (arg === '-p' || arg === '--patch') patch = true;
    else if (arg === '--to') to = args[++i];
    else if (arg.startsWith('--to=')) to = arg.slice('--to='.length);
    else if (arg.startsWith('-') && arg !== '-') {
      throw new UsageError(`"git add ${arg}" is not available with isolated staging areas.`, {
        hint: 'Stage paths with "git add <path>" or hunks with "git add -p <path>". For Git\'s shared index use native Git: command git add ' + args.join(' '),
      });
    } else paths.push(arg);
  }
  if (to === undefined && args.includes('--to')) throw new UsageError('--to needs a component name.');
  if (paths.length === 0) throw new UsageError('Name what to stage: git add <path>...');
  return { paths, patch, ...(to !== undefined ? { to } : {}) };
}
