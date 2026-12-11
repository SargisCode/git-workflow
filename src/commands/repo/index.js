import { Command, Needs } from '../../cli/command.js';
import { UsageError } from '../../utils/errors.js';
import { ListSubcommand } from './list.js';
import { RegisterSubcommand } from './register.js';
import { ShowSubcommand } from './show.js';
import { UnregisterSubcommand } from './unregister.js';
import { UpdateSubcommand } from './update.js';

const SUBCOMMANDS = new Map(
  [RegisterSubcommand, ListSubcommand, ShowSubcommand, UpdateSubcommand, UnregisterSubcommand].map((type) => [type.id, type]),
);

export class RepoCommand extends Command {
  static id = 'repo';
  static needs = Needs.REGISTRY;

  static get subcommands() {
    return [...SUBCOMMANDS.keys()];
  }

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
