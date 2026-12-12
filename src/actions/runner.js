import { Registrations } from './repo/index.js';
import { mainDirectory } from '../config/repositories.js';
import { WorkflowServices } from '../config/services.js';
import { GitClient } from '../git/git-client.js';
import { Repository } from '../git/repository.js';
import { ConfigError, ExitCode, UsageError, WorkflowError } from '../utils/errors.js';
import { createMemoryLogger } from '../utils/logger.js';
import { Needs } from './action.js';
import { createActionRegistry } from './index.js';
import { NonInteractiveUi } from './ui.js';

export class WorkflowRunner {
  #cwd;
  #env;
  #logger;
  #ui;
  #terminal;
  #services;
  #actions;

  constructor(io = {}, actions = createActionRegistry()) {
    this.#cwd = io.cwd ?? process.cwd();
    this.#env = io.env ?? process.env;
    this.#logger = io.logger ?? createMemoryLogger();
    this.#ui = io.ui ?? new NonInteractiveUi(this.#logger);
    this.#terminal = io.terminal;
    this.#services = io.services ?? new WorkflowServices(this.#env);
    this.#actions = actions;
  }

  get logger() {
    return this.#logger;
  }

  async run(id, options = {}) {
    try {
      return await this.#dispatch(id, options);
    } catch (error) {
      return WorkflowRunner.reportError(error, this.#logger, this.#env);
    }
  }

  async #dispatch(id, options) {
    const action = this.#actions.get(id);
    if (!action) throw new UsageError(`Unknown action "${id}".`);
    const spec = action.spec;
    const context = { cwd: this.#cwd, env: this.#env, logger: this.#logger, services: this.#services, ui: this.#ui };
    if (spec.needs === Needs.REGISTRY) return action.run(context, options);

    context.repo = await Repository.open(new GitClient({ cwd: this.#cwd, env: this.#env, terminal: this.#terminal }));
    if (spec.needs === Needs.REPOSITORY) return action.run(context, options);

    const loaded = await this.#services.loader.load(context.repo);
    if (spec.workflow && loaded.mode === 'configured' && !loaded.configured) throw this.#notRegistered(context.repo);
    if (spec.requiresRegistration && !loaded.configured) throw this.#notRegistered(context.repo);
    for (const warning of loaded.config.warnings ?? []) this.#logger.warn(warning);

    return action.run(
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

  #notRegistered(repo) {
    return new Registrations(this.#services).notRegistered(mainDirectory(repo));
  }

  static reportError(error, logger, env = process.env) {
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
    return ExitCode.ERROR;
  }
}
