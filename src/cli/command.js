/**
 * What a command needs before it can run; the application provides it in the context.
 */
export const Needs = Object.freeze({
  /** Works anywhere: { cwd, env, logger, services }. */
  NOTHING: 'nothing',
  /** Manages registrations; adds { ui }. */
  REGISTRY: 'registry',
  /** Needs a repository but no configuration; adds { repo }. */
  REPOSITORY: 'repository',
  /** Needs a repository and a valid configuration; adds { config, configSource, ... }. */
  CONFIGURATION: 'configuration',
});

/**
 * @typedef {object} CommandContext
 * @property {string} cwd
 * @property {NodeJS.ProcessEnv} env
 * @property {ReturnType<import('../utils/logger.js').createLogger>} logger
 * @property {import('../config/services.js').WorkflowServices} services
 * @property {object} [ui] Prompt implementation (see src/prompts/ui.js).
 * @property {import('../git/repository.js').Repository} [repo]
 * @property {import('../config/schema.js').WorkflowConfig} [config]
 * @property {'file' | 'detected'} [configSource]
 * @property {string | null} [configFile]
 * @property {string | null} [globalFile]
 * @property {string | null} [matchedBy]
 * @property {string} [mode]
 */

/**
 * A git-workflow command. Subclasses declare what they need with static fields and
 * implement run(); the application checks the requirements and builds the context.
 */
export class Command {
  /** The command name on the command line. */
  static id = '';

  /** @type {string} One of Needs. */
  static needs = Needs.CONFIGURATION;

  /**
   * Started by the shell integration for "git add ." / "git commit" / "git push": runs
   * native Git where the workflow does not apply, and requires a registration otherwise.
   */
  static workflow = false;

  /** Changes the repository: refused when re-entered from a Git process git-workflow started. */
  static changesRepository = false;

  /** Refused in a repository that is not registered, whatever the mode. */
  static requiresRegistration = false;

  get id() {
    return /** @type {typeof Command} */ (this.constructor).id;
  }

  get spec() {
    const { needs, workflow, changesRepository, requiresRegistration } = /** @type {typeof Command} */ (this.constructor);
    return { needs, workflow, changesRepository, requiresRegistration };
  }

  /**
   * @param {CommandContext} context
   * @param {object} [options] parsed command-line options
   * @returns {Promise<number>} exit code
   */
  // eslint-disable-next-line no-unused-vars
  async run(context, options = {}) {
    throw new Error(`${this.constructor.name} does not implement run()`);
  }
}

/** The commands the CLI knows, by name. */
export class CommandRegistry {
  #commands = new Map();

  /** @param {...Command} commands */
  register(...commands) {
    for (const command of commands) {
      if (this.#commands.has(command.id)) throw new Error(`Command "${command.id}" is registered twice.`);
      this.#commands.set(command.id, command);
    }
    return this;
  }

  /** @returns {Command | undefined} */
  get(id) {
    return this.#commands.get(id);
  }

  get ids() {
    return [...this.#commands.keys()];
  }
}
