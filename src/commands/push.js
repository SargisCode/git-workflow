import { Command } from '../cli/command.js';
import { classifyPushFailure } from '../git/remote.js';
import { ExitCode, UsageError, UserCancelledError, WorkflowError } from '../utils/errors.js';
import { describeGroups, countGroups, listUnpushedCommits, planPush, pushChoices } from '../workflow/push-plan.js';

/**
 * Component push: when the unpushed commits belong to more than one component (or
 * --area is given), let the user pick ONE component and publish exactly the commits that
 * Git needs for it: that component's commits plus every earlier unpushed commit (its
 * ancestors), which are listed and confirmed explicitly. Later commits stay unpushed.
 *
 * @returns {Promise<null | { plan: ReturnType<typeof planPush>, remaining: string }>}
 *   null: not applicable (no components, one group only, or --all): use the plain push.
 */
async function chooseComponentPush({ repo, config, ui, logger }, { exclude, destination, options }) {
  if (options.all || config.areas.length === 0) return null;
  const commits = await listUnpushedCommits(repo, config, exclude);
  const choices = pushChoices(commits, config);
  const wanted = options.areas ?? [];
  if (wanted.length > 1) {
    throw new UsageError('Push one component at a time (one --area).', {
      hint: 'Each push publishes one component and the commits before it.',
    });
  }
  // A menu only when the choice changes what is published: if every component's last
  // commit is the same one (a single component, or one commit touching them all, such as
  // the first commit of a new branch), all choices would push the same commits.
  if (wanted.length === 0 && new Set(choices.map((choice) => choice.tip)).size <= 1) return null;

  if (wanted.length === 0 && options.yes) {
    throw new UsageError(
      `The unpushed commits belong to ${choices.length} components (${choices.map((c) => c.label).join(', ')}); choose one.`,
      { hint: 'Pass --area <component> to push one component (and the commits it depends on), or --all to push every commit.' },
    );
  }
  const key = wanted[0] ?? (await ui.selectPushComponent({ components: choices }));
  if (key === 'cancel') throw new UserCancelledError('Push cancelled. Nothing was pushed.');
  const plan = planPush(commits, key);
  if (!plan) {
    const known = config.areas.some((area) => area.name === key);
    throw new UsageError(
      known ? `"${key}" has no unpushed commits; nothing was pushed.` : `Unknown component "${key}".`,
      { hint: choices.length ? `Components with unpushed commits: ${describeGroups(choices)}.` : undefined },
    );
  }
  const remaining = describeGroups(countGroups(plan.remaining, config));
  ui.showComponentPushPlan({ plan, destination, remaining });
  const mustAsk = !options.yes && (config.push.confirm || plan.dependencies.length > 0 || !wanted.length);
  if (mustAsk && !(await ui.confirmComponentPush({ dependencies: plan.dependencies.length > 0, count: plan.published.length }))) {
    throw new UserCancelledError('Push cancelled. Nothing was pushed.');
  }
  if (options.yes && plan.dependencies.length) {
    logger.warn(`Also publishing ${plan.dependencies.length} dependent commit(s): ${plan.dependencyGroups.map((g) => `${g.label} (${g.count})`).join(', ')}.`);
  }
  return { plan, remaining };
}

export class PushCommand extends Command {
  static id = 'push';
  static workflow = true;
  static changesRepository = true;

  /**
   * Interactive replacement for a bare `git push`.
   *
   * Shows where the branch goes and asks before pushing. It never force-pushes, never
   * switches branches and never rewrites history; with an upstream it runs exactly
   * `git push`, without one it offers `git push --set-upstream <remote> HEAD`.
   *
   * @param {import('../cli/command.js').CommandContext} context
   * @param {{ yes?: boolean, setUpstream?: boolean, remote?: string }} [options]
   */
  async run({ repo, config, ui, logger }, options = {}) {
    const branch = await repo.currentBranch();
    if (!branch) {
      throw new WorkflowError('HEAD is detached: there is no branch to push.', {
        hint: 'Check out a branch first ("git switch <branch>", or "git switch -c <new-branch>" to keep these commits). Nothing was pushed.',
      });
    }
    if (!(await repo.headCommit())) {
      throw new WorkflowError(`Branch "${branch}" has no commits yet; there is nothing to push.`, {
        hint: 'Create a commit first with "git commit".',
      });
    }
    const operation = repo.operationInProgress();
    if (operation)
      logger.warn(`A ${operation} is in progress; only commits that already exist will be pushed.`);

    const remotes = await repo.remotes.list();
    if (remotes.length === 0) {
      throw new WorkflowError('No Git remote is configured for this repository.', {
        hint: 'Add one with "git remote add origin <url>", then run "git push" again.',
      });
    }

    const upstream = await repo.remotes.upstream();
    const shouldConfirm = config.push.confirm && !options.yes;
    let args;
    let destination;
    /** Set when one component was chosen; the push then moves the branch to its last commit. */
    let selection = null;
    let trackAfterPush = null;

    if (upstream) {
      // Where a plain "git push" goes, as Git resolves it. When Git cannot tell (for example
      // push.default=simple with an upstream branch of another name), native "git push"
      // refuses, so nothing may be pushed here either: never guess the upstream instead.
      const target = await repo.remotes.pushTarget(branch);
      if (!target) {
        throw new WorkflowError(
          `Git cannot tell where "git push" would send "${branch}" (its upstream is ${upstream}). Nothing was pushed.`,
          {
            hint:
              'This happens with push.default=simple (Git\'s default) when the upstream branch has another name, or with push.default=nothing. ' +
              `Push to a branch of the same name with "command git push -u <remote> HEAD", or, to push to ${upstream}, set "git config push.default upstream".`,
          },
        );
      }
      const { remote } = target;
      destination = (await repo.remotes.pushDestination()) ?? upstream;
      // Compare with where the commits actually go: in a triangular workflow (pull from
      // "upstream", push to a fork) the push destination differs from the upstream.
      const counts =
        destination === upstream ? await repo.remotes.aheadBehind() : await repo.remotes.aheadBehind('@{push}');
      ui.showPushSummary({
        branch,
        remote,
        url: remote && remote !== '.' ? await repo.remotes.url(remote) : null,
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
      selection = await chooseComponentPush({ repo, config, ui, logger }, { exclude: [target.tracking], destination, options });
      if (selection) {
        args = [remote, `${selection.plan.tip.sha}:${target.ref}`];
      } else {
        if (shouldConfirm && !(await ui.confirmPush({ destination }))) {
          throw new UserCancelledError('Push cancelled. Nothing was pushed.');
        }
        args = [];
      }
    } else {
      const resolved = await repo.remotes.defaultRemote(branch, remotes);
      let remote = options.remote ?? (resolved.ambiguous ? null : resolved.remote);
      if (options.remote !== undefined && !remotes.includes(options.remote)) {
        throw new UsageError(`Unknown remote "${options.remote}".`, {
          hint: `Configured remotes: ${remotes.join(', ')}.`,
        });
      }
      if (!remote)
        remote = await ui.selectRemote({ remotes, defaultValue: resolved.remote ?? remotes[0] });
      destination = `${remote}/${branch}`;
      selection = await chooseComponentPush({ repo, config, ui, logger }, {
        exclude: [`--remotes=${remote}`],
        destination,
        options,
      });

      ui.showPushSummary({
        branch,
        remote,
        url: await repo.remotes.url(remote),
        upstream: null,
        destination,
        ahead: await repo.remotes.countUnpushedCommits(remote),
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
      if (selection) {
        // "--set-upstream" needs a branch as source; set the tracking after the push instead.
        args = [remote, `${selection.plan.tip.sha}:refs/heads/${branch}`];
        trackAfterPush = `${remote}/${branch}`;
      } else {
        args = ['--set-upstream', remote, 'HEAD'];
      }
    }

    const result = await repo.remotes.push(args);
    if (result.code !== 0) {
      const failure = classifyPushFailure(result.stderr);
      throw new WorkflowError(failure.message, { hint: failure.hint, exitCode: result.code });
    }
    if (!selection) {
      logger.success(`Pushed "${branch}" to ${destination}.`);
      return ExitCode.OK;
    }
    if (trackAfterPush) {
      const tracked = await repo.git.run(['branch', `--set-upstream-to=${trackAfterPush}`, branch]);
      if (tracked.code !== 0) logger.warn(`Pushed, but the upstream could not be set: ${tracked.stderr.trim()}`);
    }
    const { plan, remaining } = selection;
    const extra = plan.dependencies.length
      ? ` together with the ${plan.dependencies.length} commit(s) it depends on: ${plan.dependencyGroups.map((g) => `${g.label} (${g.count})`).join(', ')}`
      : '';
    logger.success(`Pushed ${plan.label} (${plan.own.length} commit(s))${extra} to ${destination}; it is now at ${plan.tip.short}.`);
    logger.info(remaining ? `Still unpushed: ${remaining}. Run "git push" again to choose the next one.` : 'Nothing is left to push.');
    return ExitCode.OK;
  }
}
