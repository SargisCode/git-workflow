import { modeFromEnv } from '../../config/loader.js';
import { mainDirectory } from '../../config/repositories.js';
import { ConfigCommand } from '../config.js';
import { RegistrationEditor } from './editor.js';
import { nameOf, RepoSubcommand } from './subcommand.js';

/** git-workflow repo show [<target>] [--json]: a registration and the configuration it gives. */
export class ShowSubcommand extends RepoSubcommand {
  static id = 'show';

  async run(target, options) {
    const { cwd } = this.context;
    const { logger, services } = this;
    const located = await this.registrations.locate(target, cwd);
    if (!options.json) {
      logger.log(`Registration:   ${nameOf(located.file)}`);
      if (located.repo) logger.log(`Repository:     ${mainDirectory(located.repo)}`);
    }
    const display = new ConfigCommand();
    if (located.repo) {
      const loaded = await services.loader.load(located.repo);
      return display.run(
        {
          config: loaded.config,
          configSource: loaded.source,
          configFile: loaded.file,
          globalFile: loaded.globalFile,
          matchedBy: loaded.matchedBy,
          mode: loaded.mode,
          logger,
          services,
        },
        options,
      );
    }
    // The repository is not available (moved or deleted): show the stored settings.
    const git = services.homeGit();
    const global = await services.loader.loadGlobal(git);
    const { parsed, config } = await new RegistrationEditor(services, git).validate(located.file, global);
    if (!options.json) logger.warn(`The repository is not available (${parsed.matches.join(', ')}).`);
    return display.run(
      {
        config,
        configSource: parsed.hasAreas ? 'file' : 'detected',
        configFile: located.file,
        globalFile: global?.file ?? null,
        matchedBy: located.matchedBy ?? parsed.matches.join(', '),
        mode: modeFromEnv(services.env) ?? parsed.mode ?? global?.mode ?? 'configured',
        logger,
        services,
      },
      options,
    );
  }
}
