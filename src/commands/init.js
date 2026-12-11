import { Command, Needs } from '../cli/command.js';
import { ExitCode, UserCancelledError, WorkflowError } from '../utils/errors.js';
import { ConfigLoader } from '../config/loader.js';

export class InitCommand extends Command {
  static id = 'init';
  static needs = Needs.REPOSITORY;

  /**
   * git-workflow init: inspect the repository, show a proposed configuration and write it
   * to ~/.git-workflow/config/repositories/ only after confirmation. Nothing is written
   * into the repository, and an existing configuration is never overwritten.
   *
   * @param {import('../cli/command.js').CommandContext} context
   * @param {{ yes?: boolean }} [options]
   */
  async run({ repo, ui, logger, services }, options = {}) {
    const existing = await services.registry.find(repo);
    if (existing) {
      throw new WorkflowError(
        `This repository is already configured by ${services.home.display(existing.file)} (${existing.matchedBy}); it was left unchanged.`,
        { hint: 'Run "git-workflow config" to validate and display it.' },
      );
    }
    const proposal = await services.loader.propose(repo);
    ui.showConfigProposal({
      config: proposal.settings,
      file: services.home.display(proposal.file),
      text: proposal.text,
    });
    if (Object.keys(proposal.settings.areas).length === 0) {
      logger.warn('No project areas were detected; add [area "name"] sections after creating the file.');
    }
    const accepted = options.yes ? true : await ui.confirmWriteConfig();
    if (!accepted) throw new UserCancelledError('Nothing was written.');
    const file = ConfigLoader.write(proposal);
    logger.success(`Created ${services.home.display(file)}`);
    logger.hint('Review the areas and scopes; the repository itself was not changed.');
    return ExitCode.OK;
  }
}
