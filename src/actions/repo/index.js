import { Action, Needs } from '../action.js';
import { UsageError } from '../../utils/errors.js';
import { RegisterSubcommand } from './register.js';
import { UnregisterSubcommand } from './unregister.js';
import { UpdateSubcommand } from './update.js';

const SUBCOMMANDS = new Map(
  [RegisterSubcommand, UpdateSubcommand, UnregisterSubcommand].map((type) => [type.id, type]),
);

export class RepoAction extends Action {
  static id = 'repo';
  static needs = Needs.REGISTRY;

  static get subcommands() {
    return [...SUBCOMMANDS.keys()];
  }

  async run(context, options = {}) {
    const { subcommand, target } = options;
    const Subcommand = SUBCOMMANDS.get(subcommand);
    if (!Subcommand) {
      throw new UsageError(subcommand ? `Unknown repository action "${subcommand}".` : 'Missing repository action.', {
        hint: `Use one of: ${RepoAction.subcommands.map((name) => `"${name}"`).join(', ')}`,
      });
    }
    return new Subcommand(context).run(target, options);
  }
}

export { Registrations } from './registrations.js';
