import { Command, Needs } from '../../cli/command.js';
import { UsageError } from '../../utils/errors.js';
import { ListSubcommand } from './list.js';
import { RegisterSubcommand } from './register.js';
import { ShowSubcommand } from './show.js';
import { UnregisterSubcommand } from './unregister.js';
import { UpdateSubcommand } from './update.js';

/**
 * @typedef {object} RepoOptions
 * @property {string} [subcommand]
 * @property {string} [target]
 * @property {string} [from]
 * @property {string[]} [areas]
 * @property {string[]} [scopes]
 * @property {string[]} [descriptions]
 * @property {string[]} [removeAreas]
 * @property {string[]} [types]
 * @property {string[]} [set]
 * @property {string[]} [unset]
 * @property {boolean} [noDetect]
 * @property {boolean} [yes]
 * @property {boolean} [json]
 */

const SUBCOMMANDS = new Map(
  [RegisterSubcommand, ListSubcommand, ShowSubcommand, UpdateSubcommand, UnregisterSubcommand].map((type) => [type.id, type]),
);

/**
 * git-workflow repo <register|list|show|update|unregister>
 *
 * Manages repository registrations: the files in ~/.git-workflow/config/repositories/.
 * A registration is an ordinary repository configuration file whose "match" line is
 * "path:<absolute root of the main working tree>", so it also covers linked worktrees.
 * Nothing is ever written into, or removed from, a registered repository.
 */
export class RepoCommand extends Command {
  static id = 'repo';
  static needs = Needs.REGISTRY;

  /** Names of the subcommands. */
  static get subcommands() {
    return [...SUBCOMMANDS.keys()];
  }

  /**
   * @param {import('../../cli/command.js').CommandContext} context
   * @param {RepoOptions} [options]
   */
  async run(context, options = {}) {
    const { subcommand, target } = options;
    const Subcommand = SUBCOMMANDS.get(subcommand);
    if (!Subcommand) {
      throw new UsageError(subcommand ? `Unknown repo command "${subcommand}".` : 'Missing repo command.', {
        hint: `Use one of: ${RepoCommand.subcommands.map((name) => `git-workflow repo ${name}`).join(', ')}`,
      });
    }
    return new Subcommand(context).run(target, options);
  }
}

export { Registrations } from './registrations.js';
