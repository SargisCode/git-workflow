import { Registrations } from './registrations.js';

/**
 * One "git-workflow repo <name>" subcommand, bound to the context of a run.
 */
export class RepoSubcommand {
  /** The subcommand name on the command line. */
  static id = '';

  /** @param {import('../../cli/command.js').CommandContext} context */
  constructor(context) {
    this.context = context;
    this.services = context.services;
    this.home = context.services.home;
    this.logger = context.logger;
    this.registrations = new Registrations(context.services);
  }

  /**
   * @param {string | undefined} target
   * @param {import('./index.js').RepoOptions} options
   * @returns {Promise<number>}
   */
  // eslint-disable-next-line no-unused-vars
  async run(target, options) {
    throw new Error(`${this.constructor.name} does not implement run()`);
  }

  /** Show a path with the home directory abbreviated. */
  display(file) {
    return this.home.display(file);
  }
}

export const nameOf = Registrations.nameOf;
