import { displayPath } from '../config/home.js';
import { proposeConfig, writeConfig } from '../config/loader.js';
import { findRepositoryConfig } from '../config/repositories.js';
import { ExitCode, UserCancelledError, WorkflowError } from '../utils/errors.js';

/**
 * git-workflow init: inspect the repository, show a proposed configuration and write it
 * to ~/.git-workflow/config/repositories/ only after confirmation. Nothing is written
 * into the repository, and an existing configuration is never overwritten.
 *
 * @param {import('./add.js').CommandContext & { env: NodeJS.ProcessEnv }} context
 * @param {{ yes?: boolean }} [options]
 */
export async function runInit({ repo, ui, logger, env }, options = {}) {
  const existing = await findRepositoryConfig(repo, env);
  if (existing) {
    throw new WorkflowError(
      `This repository is already configured by ${displayPath(existing.file, env)} (${existing.matchedBy}); it was left unchanged.`,
      { hint: 'Run "git-workflow config" to validate and display it.' },
    );
  }
  const proposal = await proposeConfig(repo, { env });
  ui.showConfigProposal({
    config: proposal.settings,
    file: displayPath(proposal.file, env),
    text: proposal.text,
  });
  if (Object.keys(proposal.settings.areas).length === 0) {
    logger.warn('No project areas were detected; add [area "name"] sections after creating the file.');
  }
  const accepted = options.yes ? true : await ui.confirmWriteConfig();
  if (!accepted) throw new UserCancelledError('Nothing was written.');
  const file = writeConfig(proposal);
  logger.success(`Created ${displayPath(file, env)}`);
  logger.hint('Review the areas and scopes; the repository itself was not changed.');
  return ExitCode.OK;
}
