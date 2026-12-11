import { ExitCode, UserCancelledError, WorkflowError } from '../utils/errors.js';
import { WorkflowHome } from '../config/home.js';
import { ConfigLoader } from '../config/loader.js';
import { RepositoryRegistry } from '../config/repositories.js';

/**
 * git-workflow init: inspect the repository, show a proposed configuration and write it
 * to ~/.git-workflow/config/repositories/ only after confirmation. Nothing is written
 * into the repository, and an existing configuration is never overwritten.
 *
 * @param {import('./add.js').CommandContext & { env: NodeJS.ProcessEnv }} context
 * @param {{ yes?: boolean }} [options]
 */
export async function runInit({ repo, ui, logger, env }, options = {}) {
  const existing = await new RepositoryRegistry({ env }).find(repo);
  if (existing) {
    throw new WorkflowError(
      `This repository is already configured by ${new WorkflowHome(env).display(existing.file)} (${existing.matchedBy}); it was left unchanged.`,
      { hint: 'Run "git-workflow config" to validate and display it.' },
    );
  }
  const proposal = await new ConfigLoader({ env }).propose(repo);
  ui.showConfigProposal({
    config: proposal.settings,
    file: new WorkflowHome(env).display(proposal.file),
    text: proposal.text,
  });
  if (Object.keys(proposal.settings.areas).length === 0) {
    logger.warn('No project areas were detected; add [area "name"] sections after creating the file.');
  }
  const accepted = options.yes ? true : await ui.confirmWriteConfig();
  if (!accepted) throw new UserCancelledError('Nothing was written.');
  const file = ConfigLoader.write(proposal);
  logger.success(`Created ${new WorkflowHome(env).display(file)}`);
  logger.hint('Review the areas and scopes; the repository itself was not changed.');
  return ExitCode.OK;
}
