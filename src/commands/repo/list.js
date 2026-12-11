import { existsSync } from 'node:fs';
import { ConfigFile } from '../../config/config-file.js';
import { parseMatch } from '../../config/repositories.js';
import { GitClient } from '../../git/git-client.js';
import { Repository } from '../../git/repository.js';
import { ExitCode } from '../../utils/errors.js';
import { nameOf, RepoSubcommand } from './subcommand.js';

/** git-workflow repo list [--json]: every registration, marking the current repository's. */
export class ListSubcommand extends RepoSubcommand {
  static id = 'list';

  async run(_target, options) {
    const { cwd, env } = this.context;
    const { logger } = this;
    const git = this.services.homeGit();
    let current = null;
    try {
      const repo = await Repository.open(new GitClient({ cwd, env }));
      current = (await this.services.registry.find(repo))?.file ?? null;
    } catch {
      current = null;
    }

    const entries = [];
    for (const file of this.registrations.files()) {
      const entry = { name: nameOf(file), file, current: file === current };
      try {
        const parsed = await ConfigFile.read(git, file, 'repository');
        const matches = parsed.matches.map((line) => parseMatch(line, env));
        entry.matches = parsed.matches;
        entry.paths = matches.filter((match) => match.kind === 'path').map((match) => match.value);
        entry.exists = entry.paths.length === 0 ? null : entry.paths.some((dir) => existsSync(dir));
        entry.areas = Object.keys(parsed.settings.areas ?? {});
        entry.mode = parsed.mode ?? null;
      } catch (error) {
        entry.error = error.message;
      }
      entries.push(entry);
    }

    if (options.json) {
      logger.log(JSON.stringify(entries, null, 2));
      return ExitCode.OK;
    }
    if (entries.length === 0) {
      logger.info('No repositories are registered.');
      logger.hint('Register one with: git-workflow repo register <path>');
      return ExitCode.OK;
    }
    logger.log(`Registered repositories (${entries.length}) in ${this.display(this.home.repositoriesDir)}:`);
    logger.log('');
    const width = Math.max(4, ...entries.map((entry) => entry.name.length));
    for (const entry of entries) {
      const marker = entry.current ? '*' : ' ';
      if (entry.error) {
        logger.log(`${marker} ${entry.name.padEnd(width)}  INVALID: ${entry.error}`);
        continue;
      }
      const where = entry.paths.length ? entry.paths.map((dir) => this.display(dir)).join(', ') : entry.matches.join(', ');
      const status = entry.exists === false ? '  (directory not found)' : '';
      const areas = entry.areas.length ? `${entry.areas.length} area(s)` : 'areas detected';
      const mode = entry.mode ? `, mode ${entry.mode}` : '';
      logger.log(`${marker} ${entry.name.padEnd(width)}  ${where}  [${areas}${mode}]${status}`);
    }
    if (current) {
      logger.log('');
      logger.log('* the repository of the current directory');
    }
    return ExitCode.OK;
  }
}
