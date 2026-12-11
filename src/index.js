import { readFileSync } from 'node:fs';
import {
  MANAGEMENT_ROUTES,
  ROUTES,
  SETUP_ROUTES,
  STANDALONE_ROUTES,
  WORKFLOW_COMMANDS,
} from './cli/router.js';
import { notRegistered } from './commands/repo.js';
import { parseShellAdd, runStage } from './commands/staging.js';
import { mainDirectory, RepositoryRegistry } from './config/repositories.js';
import { USAGE, parseArguments } from './cli/arguments.js';
import { ConfigLoader, modeFromEnv } from './config/loader.js';
import { ACTIVE_MARKER, GitClient } from './git/git-client.js';
import { Repository } from './git/repository.js';
import { createInteractiveUi, createNonInteractiveUi } from './prompts/index.js';
import { ExitCode, WorkflowError, ConfigError, UsageError, isPromptExit } from './utils/errors.js';
import { createLogger } from './utils/logger.js';

function readVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

/** True when questions can be asked on this terminal. */
function isInteractiveTerminal(stdin, stdout) {
  return Boolean(stdin?.isTTY && stdout?.isTTY);
}

/**
 * Run the CLI and return the exit code. Never calls process.exit itself.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {object} [io]
 * @param {string} [io.cwd]
 * @param {NodeJS.ProcessEnv} [io.env]
 * @param {ReturnType<typeof createLogger>} [io.logger]
 * @param {object} [io.ui] Prompt implementation (tests inject a scripted one).
 * @param {NodeJS.ReadStream} [io.stdin]
 * @param {object} [io.terminal] Streams for interactive Git commands.
 */
export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const logger = io.logger ?? createLogger();
  const stdin = io.stdin ?? process.stdin;

  try {
    // "git add <paths>" from the shell integration: isolated staging areas when the
    // repository uses them, otherwise exactly the native command.
    if (argv[0] === 'add' && argv.length > 1 && !(argv.length === 2 && argv[1] === '.') && env.GIT_WORKFLOW_SHELL) {
      return await shellAdd(argv, { cwd: io.cwd ?? process.cwd(), env, logger, terminal: io.terminal });
    }
    const { command, options } = parseArguments(argv);
    if (command === 'help') {
      logger.log(USAGE.trimEnd());
      return ExitCode.OK;
    }
    if (command === 'version') {
      logger.log(readVersion());
      return ExitCode.OK;
    }

    const cwd = io.cwd ?? process.cwd();
    if (STANDALONE_ROUTES[command])
      return await STANDALONE_ROUTES[command]({ cwd, env, logger }, options);

    if (env[ACTIVE_MARKER] === '1' && [...WORKFLOW_COMMANDS, 'stage', 'unstage'].includes(command)) {
      throw new UsageError(
        `Recursive invocation refused: "git-workflow ${command}" was started by a Git process that git-workflow itself launched.`,
        {
          hint: 'The "git" on PATH probably re-enters git-workflow. Run "git-workflow doctor", or set GIT_WORKFLOW_GIT_BINARY to the real Git executable.',
        },
      );
    }

    const ui =
      io.ui ??
      (isInteractiveTerminal(stdin, logger.stdout)
        ? createInteractiveUi(logger)
        : createNonInteractiveUi(logger));
    if (MANAGEMENT_ROUTES[command])
      return await MANAGEMENT_ROUTES[command]({ cwd, env, ui, logger }, options);

    const git = new GitClient({ cwd, env, terminal: io.terminal });
    const repo = await Repository.open(git);

    if (SETUP_ROUTES[command])
      return await SETUP_ROUTES[command]({ repo, ui, logger, env }, options);

    const shellStarted = WORKFLOW_COMMANDS.includes(command) && Boolean(env.GIT_WORKFLOW_SHELL);
    const loaded = shellStarted ? await loadForShell(repo, env, logger) : await new ConfigLoader({ env }).load(repo);
    if (shellStarted) {
      // Started by the shell integration for "git add ." / "git commit" / "git push":
      // when the mode says this repository is not handled, run exactly that native command.
      if (!loaded || loaded.mode === 'off' || (loaded.mode === 'configured' && !loaded.configured)) {
        const result = await git.interactive(argv);
        return result.code;
      }
    }
    if (WORKFLOW_COMMANDS.includes(command) && loaded.mode === 'configured' && !loaded.configured) {
      // Run directly (not through the shell integration) in a repository that the
      // "configured" mode does not handle: registration is required.
      throw notRegistered(mainDirectory(repo), env);
    }
    if (['stage', 'unstage', 'staged'].includes(command) && !loaded.configured) {
      throw notRegistered(mainDirectory(repo), env);
    }
    for (const warning of loaded.config.warnings ?? []) logger.warn(warning);

    return await ROUTES[command](
      {
        repo,
        config: loaded.config,
        configSource: loaded.source,
        configFile: loaded.file,
        globalFile: loaded.globalFile,
        matchedBy: loaded.matchedBy,
        mode: loaded.mode,
        ui,
        logger,
      },
      options,
    );
  } catch (error) {
    return reportError(error, logger, env);
  }
}

/**
 * "git add <args>" typed in the shell. Native Git runs unless the repository is registered,
 * handled by the current mode, and uses isolated staging areas.
 */
async function shellAdd(argv, { cwd, env, logger, terminal }) {
  const git = new GitClient({ cwd, env, terminal });
  const native = async () => (await git.interactive(argv)).code;
  if (env[ACTIVE_MARKER] === '1' || argv.includes('-h') || argv.includes('--help')) return native();
  let repo;
  try {
    repo = await Repository.open(git);
  } catch {
    return native(); // let Git report it exactly as it would
  }
  const loaded = await loadForShell(repo, env, logger);
  if (!loaded) return native();
  const handled = loaded.mode === 'on' || (loaded.mode === 'configured' && loaded.configured);
  if (!handled || !loaded.configured || loaded.config.staging.mode !== 'isolated') return native();
  const options = parseShellAdd(argv.slice(1));
  return runStage({ repo, config: loaded.config, logger }, options);
}

/**
 * The configuration, for a command started by the shell integration. When it cannot be
 * loaded (an invalid global file, an invalid or ambiguous repository file, detected areas
 * that are not valid) and no repository file is for this repository, the workflow would
 * not handle the repository anyway: a warning is printed and null is returned, so that the
 * native command runs instead of failing in every repository. A registered repository (or
 * GIT_WORKFLOW_MODE=on) still stops with the error.
 */
async function loadForShell(repo, env, logger) {
  try {
    return await new ConfigLoader({ env }).load(repo);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    if (modeFromEnv(env) === 'on' || (await new RepositoryRegistry({ env }).registrationStatus(repo)) !== 'no') throw error;
    logger.warn(`git-workflow configuration problem: ${error.message} Running native Git (this repository is not registered).`);
    logger.hint('See the details with "git-workflow config" or "git-workflow doctor".');
    return null;
  }
}

/**
 * Print an error and map it to an exit code.
 * @param {unknown} error
 * @param {ReturnType<typeof createLogger>} logger
 * @param {NodeJS.ProcessEnv} env
 */
export function reportError(error, logger, env = process.env) {
  if (isPromptExit(error)) {
    logger.log('');
    logger.warn('Cancelled (Ctrl+C). Nothing was changed.');
    return ExitCode.INTERRUPTED;
  }
  if (error instanceof WorkflowError) {
    if (error.exitCode === ExitCode.ABORTED) {
      logger.warn(error.message);
    } else {
      logger.error(error.message);
      if (error instanceof ConfigError)
        for (const problem of error.problems) logger.log(`    - ${problem}`);
    }
    if (error.hint) logger.hint(error.hint);
    return error.exitCode;
  }
  logger.error(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
  if (env.GIT_WORKFLOW_DEBUG && error instanceof Error) logger.log(error.stack ?? '');
  else
    logger.hint('Set GIT_WORKFLOW_DEBUG=1 for details. Nothing was changed unless reported above.');
  return ExitCode.ERROR;
}
