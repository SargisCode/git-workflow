import { Command } from '../cli/command.js';
import { ExitCode } from '../utils/errors.js';

export class ConfigCommand extends Command {
  static id = 'config';

  /**
   * git-workflow config: the configuration has already been loaded and validated by the
   * router (invalid files stop there with every problem listed); display it.
   *
   * @param {import('../cli/command.js').CommandContext} context
   * @param {{ json?: boolean }} [options]
   */
  async run(
    { config, configSource, configFile, globalFile, matchedBy, mode, logger, services },
    options = {},
  ) {
    if (options.json) {
      logger.log(JSON.stringify({ ...config, mode, file: configFile, globalFile, matchedBy }, null, 2));
      return ExitCode.OK;
    }
    if (configFile) {
      logger.success(`Configuration is valid: ${services.home.display(configFile)}`);
      logger.log(`Matched by:     ${matchedBy}`);
    } else {
      logger.success(
        'No repository configuration matches this repository: it is not registered (register it with "git-workflow repo register", or "git-workflow init").',
      );
    }
    logger.log(`Global file:    ${globalFile ? services.home.display(globalFile) : '(none; built-in defaults)'}`);
    logger.log(`Mode:           ${mode}`);
    logger.log('');
    logger.log(`Project areas${configSource === 'detected' ? ' (detected from the layout)' : ''}:`);
    if (config.areas.length === 0) logger.log('  (none; only "all" is offered)');
    const width = Math.max(4, ...config.areas.map((area) => area.name.length));
    for (const area of config.areas) {
      logger.log(
        `  ${area.name.padEnd(width)}  scope: ${area.scope.padEnd(width)}  paths: ${area.paths.join(', ')}`,
      );
    }
    logger.log('');
    logger.log(`Commit types:   ${config.commit.types.map((entry) => entry.type).join(', ')}`);
    logger.log(`Suggest type:   ${config.commit.suggestType}`);
    logger.log(`Custom types:   ${config.commit.allowCustomType}`);
    logger.log(`Confirm commit: ${config.commit.confirm}`);
    logger.log(`Header length:  ≤ ${config.commit.maxHeaderLength}`);
    logger.log(`Confirm push:   ${config.push.confirm}`);
    logger.log(`Selection TTL:  ${config.state.ttlHours} h`);
    return ExitCode.OK;
  }
}
