import {
  getConfigValue,
  getCurrentBranch,
  getHeadCommit,
  getOperationInProgress,
} from '../git/repository.js';
import {
  classifyPushFailure,
  countUnpushedCommits,
  getAheadBehind,
  getPushDestination,
  getRemoteUrl,
  getUpstream,
  listRemotes,
  push,
  resolveDefaultRemote,
} from '../git/remote.js';
import { ExitCode, UsageError, UserCancelledError, WorkflowError } from '../utils/errors.js';

/**
 * Interactive replacement for a bare `git push`.
 *
 * Shows where the branch goes and asks before pushing. It never force-pushes, never
 * switches branches and never rewrites history; with an upstream it runs exactly
 * `git push`, without one it offers `git push --set-upstream <remote> HEAD`.
 *
 * @param {import('./add.js').CommandContext} context
 * @param {{ yes?: boolean, setUpstream?: boolean, remote?: string }} [options]
 */
export async function runPush({ repo, config, ui, logger }, options = {}) {
  const branch = await getCurrentBranch(repo);
  if (!branch) {
    throw new WorkflowError('HEAD is detached: there is no branch to push.', {
      hint: 'Check out a branch first ("git switch <branch>", or "git switch -c <new-branch>" to keep these commits). Nothing was pushed.',
    });
  }
  if (!(await getHeadCommit(repo))) {
    throw new WorkflowError(`Branch "${branch}" has no commits yet; there is nothing to push.`, {
      hint: 'Create a commit first with "git commit".',
    });
  }
  const operation = getOperationInProgress(repo);
  if (operation)
    logger.warn(`A ${operation} is in progress; only commits that already exist will be pushed.`);

  const remotes = await listRemotes(repo);
  if (remotes.length === 0) {
    throw new WorkflowError('No Git remote is configured for this repository.', {
      hint: 'Add one with "git remote add origin <url>", then run "git push" again.',
    });
  }

  const upstream = await getUpstream(repo);
  const shouldConfirm = config.push.confirm && !options.yes;
  let args;
  let destination;

  if (upstream) {
    const remote =
      (await getConfigValue(repo, `branch.${branch}.pushRemote`)) ??
      (await getConfigValue(repo, 'remote.pushDefault')) ??
      (await getConfigValue(repo, `branch.${branch}.remote`));
    destination = (await getPushDestination(repo)) ?? upstream;
    // Compare with where the commits actually go: in a triangular workflow (pull from
    // "upstream", push to a fork) the push destination differs from the upstream.
    const counts =
      destination === upstream ? await getAheadBehind(repo) : await getAheadBehind(repo, '@{push}');
    ui.showPushSummary({
      branch,
      remote,
      url: remote && remote !== '.' ? await getRemoteUrl(repo, remote) : null,
      upstream,
      destination,
      ahead: counts?.ahead ?? null,
      behind: counts?.behind ?? null,
    });

    if (counts && counts.ahead > 0 && counts.behind > 0) {
      throw new WorkflowError(
        `"${branch}" and ${destination} have diverged: ${counts.ahead} local and ${counts.behind} remote commit(s) are not on the other side. Nothing was pushed.`,
        {
          hint: `Decide how to integrate them, then run "git push" again: "git pull --rebase" (replay your commits on top), "git pull" (merge), or inspect first with "git log --oneline --left-right HEAD...${destination}". This tool never force-pushes.`,
        },
      );
    }
    if (counts && counts.ahead === 0) {
      if (counts.behind > 0) {
        logger.info(
          `Nothing to push: "${branch}" is ${counts.behind} commit(s) behind ${destination} and has no new commits (as of the last fetch).`,
        );
        logger.hint('Run "git pull" to update your branch.');
      } else {
        logger.info(
          `Nothing to push: "${branch}" is up to date with ${destination} (as of the last fetch).`,
        );
      }
      return ExitCode.OK;
    }
    if (shouldConfirm && !(await ui.confirmPush({ destination }))) {
      throw new UserCancelledError('Push cancelled. Nothing was pushed.');
    }
    args = [];
  } else {
    const resolved = await resolveDefaultRemote(repo, branch, remotes);
    let remote = options.remote ?? (resolved.ambiguous ? null : resolved.remote);
    if (options.remote !== undefined && !remotes.includes(options.remote)) {
      throw new UsageError(`Unknown remote "${options.remote}".`, {
        hint: `Configured remotes: ${remotes.join(', ')}.`,
      });
    }
    if (!remote)
      remote = await ui.selectRemote({ remotes, defaultValue: resolved.remote ?? remotes[0] });
    destination = `${remote}/${branch}`;

    ui.showPushSummary({
      branch,
      remote,
      url: await getRemoteUrl(repo, remote),
      upstream: null,
      destination,
      ahead: await countUnpushedCommits(repo, remote),
      behind: null,
    });

    let accepted;
    if (options.yes) {
      if (!options.setUpstream) {
        throw new UsageError(`Branch "${branch}" has no upstream.`, {
          hint: `Pass --set-upstream to push it to ${destination} and track it, or run interactively.`,
        });
      }
      accepted = true;
    } else {
      accepted = await ui.confirmSetUpstream({ remote, branch });
    }
    if (!accepted)
      throw new UserCancelledError(
        'Push cancelled. Nothing was pushed and no upstream was configured.',
      );
    args = ['--set-upstream', remote, 'HEAD'];
  }

  const result = await push(repo, args);
  if (result.code !== 0) {
    const failure = classifyPushFailure(result.stderr);
    throw new WorkflowError(failure.message, { hint: failure.hint, exitCode: result.code });
  }
  logger.success(`Pushed "${branch}" to ${destination}.`);
  return ExitCode.OK;
}
