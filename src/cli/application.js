import { readFileSync } from 'node:fs';
import { StageCommand, parseShellAdd } from '../commands/staging.js';
import { Registrations } from '../commands/repo/index.js';
import { modeFromEnv } from '../config/loader.js';
import { mainDirectory } from '../config/repositories.js';
import { WorkflowServices } from '../config/services.js';
import { ACTIVE_MARKER, GitClient } from '../git/git-client.js';
import { Repository } from '../git/repository.js';
import { InteractiveUi, NonInteractiveUi } from '../prompts/ui.js';
import { ConfigError, ExitCode, isPromptExit, UsageError, WorkflowError } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import { parseArguments, USAGE } from './arguments.js';
import { Needs } from './command.js';
import { createCommandRegistry } from './commands.js';

function readVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

/**
 * @typedef {object} ApplicationIo
 * @property {string} [cwd]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {ReturnType<typeof createLogger>} [logger]
 * @property {object} [ui] Prompt implementation (tests inject a scripted one).
 * @property {NodeJS.ReadStream} [stdin]
 * @property {object} [terminal] Streams for interactive Git commands.
 */

/**
 * The git-workflow command-line application: parses the arguments, provides what the
 * command needs (repository, configuration, prompts) and maps errors to exit codes.
 */
export class Application {
  #cwd;
  #env;
  #logger;
  #ui;
  #stdin;
  #terminal;
  #services;
  #commands;

  /**
   * @param {ApplicationIo} [io]
   * @param {import('./command.js').CommandRegistry} [commands]
   */
  constructor(io = {}, commands = createCommandRegistry()) {
    this.#cwd = io.cwd ?? process.cwd();
    this.#env = io.env ?? process.env;
    this.#logger = io.logger ?? createLogger();
    this.#ui = io.ui;
    this.#stdin = io.stdin ?? process.stdin;
    this.#terminal = io.terminal;
    this.#services = new WorkflowServices(this.#env);
    this.#commands = commands;
  }

  /**
   * Run the CLI and return the exit code. Never calls process.exit itself.
   * @param {string[]} argv Arguments after the script path.
   * @returns {Promise<number>}
   */
  async run(argv) {
    try {
      return await this.#dispatch(argv);
    } catch (error) {
      return Application.reportError(error, this.#logger, this.#env);
    }
  }

  async #dispatch(argv) {
    const env = this.#env;
    const logger = this.#logger;
    // "git add <paths>" from the shell integration: isolated staging areas when the
    // repository uses them, otherwise exactly the native command.
    if (argv[0] === 'add' && argv.length > 1 && !(argv.length === 2 && argv[1] === '.') && env.GIT_WORKFLOW_SHELL) {
      return this.#shellAdd(argv);
    }
    const { command: name, options } = parseArguments(argv);
    if (name === 'help') {
      logger.log(USAGE.trimEnd());
      return ExitCode.OK;
    }
    if (name === 'version') {
      logger.log(readVersion());
      return ExitCode.OK;
    }
    const command = this.#commands.get(name);
    if (!command) throw new UsageError(`Unknown command "${name}".`);
    const spec = command.spec;

    const context = { cwd: this.#cwd, env, logger, services: this.#services };
    if (spec.needs === Needs.NOTHING) return command.run(context, options);

    if (env[ACTIVE_MARKER] === '1' && spec.changesRepository) {
      throw new UsageError(
        `Recursive invocation refused: "git-workflow ${name}" was started by a Git process that git-workflow itself launched.`,
        {
          hint: 'The "git" on PATH probably re-enters git-workflow. Run "git-workflow doctor", or set GIT_WORKFLOW_GIT_BINARY to the real Git executable.',
        },
      );
    }

    context.ui = this.#createUi();
    if (spec.needs === Needs.REGISTRY) return command.run(context, options);

    const git = this.#git();
    context.repo = await Repository.open(git);
    if (spec.needs === Needs.REPOSITORY) return command.run(context, options);

    const shellStarted = spec.workflow && Boolean(env.GIT_WORKFLOW_SHELL);
    const loaded = shellStarted ? await this.#loadForShell(context.repo) : await this.#services.loader.load(context.repo);
    if (shellStarted) {
      // Started by the shell integration for "git add ." / "git commit" / "git push":
      // when the mode says this repository is not handled, run exactly that native command.
      if (!loaded || loaded.mode === 'off' || (loaded.mode === 'configured' && !loaded.configured)) {
        return (await git.interactive(argv)).code;
      }
    }
    if (spec.workflow && loaded.mode === 'configured' && !loaded.configured) {
      // Run directly (not through the shell integration) in a repository that the
      // "configured" mode does not handle: registration is required.
      throw this.#notRegistered(context.repo);
    }
    if (spec.requiresRegistration && !loaded.configured) throw this.#notRegistered(context.repo);
    for (const warning of loaded.config.warnings ?? []) logger.warn(warning);

    return command.run(
      {
        ...context,
        config: loaded.config,
        configSource: loaded.source,
        configFile: loaded.file,
        globalFile: loaded.globalFile,
        matchedBy: loaded.matchedBy,
        mode: loaded.mode,
      },
      options,
    );
  }

  /**
   * "git add <args>" typed in the shell. Native Git runs unless the repository is registered,
   * handled by the current mode, and uses isolated staging areas.
   */
  async #shellAdd(argv) {
    const env = this.#env;
    const git = this.#git();
    const native = async () => (await git.interactive(argv)).code;
    if (env[ACTIVE_MARKER] === '1' || argv.includes('-h') || argv.includes('--help')) return native();
    let repo;
    try {
      repo = await Repository.open(git);
    } catch {
      return native(); // let Git report it exactly as it would
    }
    const loaded = await this.#loadForShell(repo);
    if (!loaded) return native();
    const handled = loaded.mode === 'on' || (loaded.mode === 'configured' && loaded.configured);
    if (!handled || !loaded.configured || loaded.config.staging.mode !== 'isolated') return native();
    const context = { cwd: this.#cwd, env, logger: this.#logger, services: this.#services, repo, config: loaded.config };
    return new StageCommand().run(context, parseShellAdd(argv.slice(1)));
  }

  /**
   * The configuration, for a command started by the shell integration. When it cannot be
   * loaded (an invalid global file, an invalid or ambiguous repository file, detected areas
   * that are not valid) and no repository file is for this repository, the workflow would
   * not handle the repository anyway: a warning is printed and null is returned, so that the
   * native command runs instead of failing in every repository. A registered repository (or
   * GIT_WORKFLOW_MODE=on) still stops with the error.
   */
  async #loadForShell(repo) {
    try {
      return await this.#services.loader.load(repo);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      if (modeFromEnv(this.#env) === 'on' || (await this.#services.registry.registrationStatus(repo)) !== 'no') throw error;
      this.#logger.warn(`git-workflow configuration problem: ${error.message} Running native Git (this repository is not registered).`);
      this.#logger.hint('See the details with "git-workflow config" or "git-workflow doctor".');
      return null;
    }
  }

  #git() {
    return new GitClient({ cwd: this.#cwd, env: this.#env, terminal: this.#terminal });
  }

  /** Questions are asked only on a terminal; otherwise a question fails with the flag that answers it. */
  #createUi() {
    if (this.#ui) return this.#ui;
    const interactive = Boolean(this.#stdin?.isTTY && this.#logger.stdout?.isTTY);
    return interactive ? new InteractiveUi(this.#logger) : new NonInteractiveUi(this.#logger);
  }

  #notRegistered(repo) {
    return new Registrations(this.#services).notRegistered(mainDirectory(repo));
  }

  /**
   * Print an error and map it to an exit code.
   * @param {unknown} error
   * @param {ReturnType<typeof createLogger>} logger
   * @param {NodeJS.ProcessEnv} [env]
   */
  static reportError(error, logger, env = process.env) {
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
        if (error instanceof ConfigError) for (const problem of error.problems) logger.log(`    - ${problem}`);
      }
      if (error.hint) logger.hint(error.hint);
      return error.exitCode;
    }
    logger.error(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    if (env.GIT_WORKFLOW_DEBUG && error instanceof Error) logger.log(error.stack ?? '');
    else logger.hint('Set GIT_WORKFLOW_DEBUG=1 for details. Nothing was changed unless reported above.');
    return ExitCode.ERROR;
  }
}
