import { rmSync } from 'node:fs';
import { ConfigFile } from '../../config/config-file.js';
import { ExitCode, UserCancelledError } from '../../utils/errors.js';
import { nameOf, RepoSubcommand } from './subcommand.js';

/** git-workflow repo unregister [<target>]: remove a registration (never the repository). */
export class UnregisterSubcommand extends RepoSubcommand {
  static id = 'unregister';

  async run(target, options) {
    const { cwd, ui } = this.context;
    const { logger } = this;
    const located = await this.registrations.locate(target, cwd);
    const git = located.repo?.git ?? this.services.homeGit();
    let matches = [];
    try {
      matches = (await ConfigFile.read(git, located.file, 'repository')).matches;
    } catch {
      matches = ['(file could not be read)'];
    }
    logger.log(`Registration:   ${nameOf(located.file)}`);
    logger.log(`File:           ${this.display(located.file)}`);
    logger.log(`Matches:        ${matches.join(', ')}`);
    if (located.matchedBy && !located.matchedBy.startsWith('path:')) {
      logger.warn(`This file applies through ${located.matchedBy}, so it may also apply to other clones.`);
    }
    const accepted = options.yes ? true : await ui.confirmUnregister({ name: nameOf(located.file) });
    if (!accepted) throw new UserCancelledError('Nothing was removed.');
    rmSync(located.file);
    logger.success(`Unregistered ${nameOf(located.file)}; removed ${this.display(located.file)}.`);
    logger.hint('Only the git-workflow configuration was removed; the repository and its Git files were not changed.');
    return ExitCode.OK;
  }
}
