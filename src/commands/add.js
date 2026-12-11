import { Command } from '../cli/command.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { mainDirectory, registerCommand } from '../config/repositories.js';
import { describeChange, isStaged } from '../git/status.js';
import { ExitCode, UsageError, UserCancelledError, WorkflowError } from '../utils/errors.js';
import { areaPathspecGroups, plainPath, prefixIsInside } from '../utils/paths.js';
import { selectEntries, selectionLabel, toRepoPath } from '../workflow/selection.js';
import {
  analyzeWorkingTree,
  isNestedRepository,
  isPartiallyStaged,
  isPending,
} from '../workflow/area-detector.js';
import { StagingStore } from '../staging/isolated.js';
import { ComponentRouter } from '../staging/router.js';
import { SelectionStore } from '../state/manager.js';

const CONFLICT_MARKER = /^(<{7}|>{7})(?: |$)/m;

/** Unmerged files whose content still contains conflict markers. */
async function filesWithConflictMarkers(repo, entries) {
  const flagged = [];
  for (const entry of entries) {
    try {
      const content = await readFile(path.join(repo.root, entry.path.text), 'utf8');
      if (CONFLICT_MARKER.test(content)) flagged.push(entry.path.text);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EISDIR') flagged.push(entry.path.text);
    }
  }
  return flagged;
}

/** Counts shown before the menu (spec: modified, untracked, deleted, renamed, already staged). */
export function summarizeChanges(entries) {
  const pending = entries.filter(isPending);
  return {
    modified: pending.filter((e) => e.kind !== 'untracked' && ['M', 'T'].includes(e.y)).length,
    untracked: pending.filter((e) => e.kind === 'untracked').length,
    deleted: pending.filter((e) => e.y === 'D').length,
    conflicted: pending.filter((e) => e.kind === 'unmerged').length,
    renamed: entries.filter((e) => e.kind === 'renamed').length,
    staged: entries.filter(isStaged).length,
    partiallyStaged: entries.filter(isPartiallyStaged).length,
  };
}

/** The area containing the current directory (if it has changes), else the first with changes. */
function pickDefault(areaCounts, prefix) {
  const withChanges = areaCounts.filter((item) => item.count > 0);
  // With nested areas (front/ and front/shared/), the most specific one wins, as for
  // membership (areaPathspecGroups).
  const depth = (item) =>
    Math.max(-1, ...item.area.paths.filter((areaPath) => prefixIsInside(prefix, areaPath)).map((areaPath) => plainPath(areaPath).length));
  const containing = withChanges
    .filter((item) => depth(item) >= 0)
    .sort((a, b) => depth(b) - depth(a))[0];
  return (containing ?? withChanges[0])?.area.name ?? 'all';
}

export class AddCommand extends Command {
  static id = 'add';
  static workflow = true;
  static changesRepository = true;

  /**
   * Interactive replacement for `git add .`: stage the changes of one project area.
   *
   * Guarantees:
   *   - only files inside the selected area are staged: exactly the previewed list,
   *   - changes that are already staged stay as they are; partially staged files are
   *     left alone unless the user explicitly asks to stage their remaining changes,
   *   - untracked nested repositories are never staged (that would create a gitlink),
   *   - nothing is reset, stashed, discarded or overwritten,
   *   - cancelling at any point leaves the index untouched.
   *
   * @param {import('../cli/command.js').CommandContext} context
   * @param {{ area?: string, yes?: boolean, includePartial?: boolean }} [options]
   */
  async run({ repo, config, configSource, configFile, ui, logger }, options = {}) {
    const tree = await analyzeWorkingTree(repo, config.areas);
    const pendingAll = tree.files.filter(isPending);
    const nestedAll = tree.files.filter(isNestedRepository);
    const staged = tree.files.filter(isStaged);

    if (configSource === 'detected') {
      logger.info(
        configFile
          ? 'No project areas are configured for this repository; using areas detected from its layout. Add them with "git-workflow repo update --area NAME=PATH".'
          : `No project areas are configured for this repository: it is not registered, so areas are detected from its layout. Register it with: ${registerCommand(mainDirectory(repo))}`,
      );
    }

    if (pendingAll.length === 0) {
      if (staged.length > 0) {
        logger.info(`Nothing new to stage. ${staged.length} file(s) are already staged.`);
        logger.hint('Next: git commit');
      } else {
        logger.info('Nothing to stage: the working tree is clean.');
      }
      for (const nested of nestedAll) {
        logger.warn(`Skipped nested repository ${nested.path.text} (never staged automatically).`);
      }
      return ExitCode.OK;
    }

    const areaCounts = tree.byArea.map(({ area, files }) => ({
      area,
      count: files.filter(isPending).length,
    }));
    const unassignedCount = tree.unassigned.filter(isPending).length;

    // What to stage: one area, "all", several areas, or chosen files/directories.
    /** @type {{ kind: 'area' | 'all' | 'selection', label: string, area?: object, areas?: object[], paths: string[], files: object[] }} */
    let target;
    const all = { kind: 'all', label: 'all', paths: ['.'], files: tree.files };
    const fromSelection = (areaNames, paths) => {
      const files = selectEntries(tree.files, { areas: areaNames, paths }, config);
      const areas = config.areas.filter((candidate) => areaNames.includes(candidate.name));
      if (areas.length === 1 && paths.length === 0) {
        return { kind: 'area', label: areas[0].name, area: areas[0], paths: areas[0].paths, files };
      }
      return {
        kind: 'selection',
        label: selectionLabel({ areas: [...areaNames, ...paths], files: paths }),
        areas,
        paths: [...areas.flatMap((candidate) => candidate.paths), ...paths.map((entry) => entry || '.')],
        files,
      };
    };

    const areaOptions = options.areas ?? [];
    const pathOptions = (options.paths ?? []).map((entry) => toRepoPath(repo, entry));
    if (areaOptions.length > 0 || pathOptions.length > 0) {
      if (areaOptions.includes('all')) {
        if (areaOptions.length > 1 || pathOptions.length > 0) {
          throw new UsageError('"--area all" cannot be combined with other areas or paths.');
        }
        target = all;
      } else {
        target = fromSelection(areaOptions, pathOptions);
      }
    } else {
      ui.showChangeSummary({
        totals: summarizeChanges(tree.files),
        areaCounts,
        unassignedCount,
        stagedFiles: staged.map((entry) => entry.path.text),
      });
      const selection = await ui.selectArea({
        areaCounts,
        totalCount: pendingAll.length,
        defaultValue: pickDefault(areaCounts, repo.prefix),
      });
      if (selection === 'cancel') throw new UserCancelledError('Cancelled. Nothing was staged.');
      if (selection === 'all') target = all;
      else if (selection === 'several') {
        const names = await ui.selectAreas({ areaCounts: areaCounts.filter((item) => item.count > 0) });
        if (names.length === 0) throw new UserCancelledError('No area selected. Nothing was staged.');
        target = fromSelection(names, []);
      } else if (selection === 'files') {
        const picked = await ui.selectFiles({ tree, files: pendingAll });
        if (picked.length === 0) throw new UserCancelledError('No file selected. Nothing was staged.');
        const chosen = tree.files.filter((entry) => picked.includes(entry.path.text));
        target = {
          kind: 'selection',
          label: selectionLabel({ files: picked }),
          paths: picked,
          files: chosen,
          // Picking a file is an explicit request to stage it whole (also if partially staged).
          explicit: true,
        };
      } else if (selection === 'hunks') {
        return stageHunks({ repo, config, ui, logger }, pendingAll);
      } else {
        target = fromSelection([selection], []);
      }
    }

    const area = target.kind === 'area' ? target.area : null;
    const label = target.label;
    const inTarget = target.files;

    const unmerged = inTarget.filter((entry) => entry.kind === 'unmerged');
    const stillConflicted = await filesWithConflictMarkers(repo, unmerged);
    if (stillConflicted.length > 0) {
      throw new WorkflowError(
        `${stillConflicted.length} file(s) in "${label}" still contain merge conflict markers:\n${stillConflicted.map((file) => `    ${file}`).join('\n')}`,
        {
          hint: 'Resolve the conflicts (remove the <<<<<<< / >>>>>>> markers), then run "git add ." again. Nothing was staged.',
        },
      );
    }

    const pending = inTarget.filter(isPending);
    const partial = pending.filter(isPartiallyStaged);
    const fresh = pending.filter((entry) => !isPartiallyStaged(entry));
    const nested = inTarget.filter(isNestedRepository);
    const stagedInTarget = new Set(inTarget.filter(isStaged).map((entry) => entry.path.text));
    const stagedOutside = (await repo.index.stagedFiles())
      .map((file) => file.path.text)
      .filter((file) => !stagedInTarget.has(file));

    const branch = await repo.currentBranch();
    const head = await repo.headCommit();
    let toStageList = [];
    const remember = (fileCount) => {
      try {
        new SelectionStore(repo).save(SelectionStore.create({
            repositoryId: repo.id,
            branch,
            head,
            area: target.kind === 'selection' ? 'selection' : area ? area.name : 'all',
            scope: area ? area.scope : null,
            fileCount,
            ...(target.kind === 'selection'
              ? {
                  label,
                  paths: [...new Set([...stagedInTarget, ...toStageList.map((entry) => entry.path.text)])],
                }
              : {}),
          }));
      } catch (error) {
        logger.warn(`Could not save the area selection (${error.message}).`);
      }
    };

    for (const entry of nested) {
      logger.warn(
        `Skipping nested repository ${entry.path.text}: staging it would record a gitlink. Add it deliberately as a submodule ("command git submodule add ...") if that is intended.`,
      );
    }

    if (pending.length === 0) {
      if (target.kind !== 'all' && stagedInTarget.size > 0) {
        logger.info(
          `Nothing new to stage in ${label}; ${stagedInTarget.size} file(s) from it are already staged.`,
        );
        remember(stagedInTarget.size);
        logger.hint('Next: git commit');
      } else {
        logger.info(`No changes in ${label}. Nothing was staged.`);
      }
      return ExitCode.OK;
    }

    const describe = (entry) => ({
      change: entry.kind === 'unmerged' ? 'resolved' : describeChange(entry),
      path: entry.path.text,
    });
    // "Equivalent to: git add -- <paths>" is only true for plain configured paths. A nested
    // area excluded from this one, or a "literal:"/"glob:" path, makes plain "git add" stage
    // something else; the exact files are shown then.
    const involved = target.area ? [target.area] : (target.areas ?? []);
    const plainAreas = involved.every(
      (candidate) =>
        candidate.paths.every((entry) => !/^(literal|glob):/.test(entry)) &&
        areaPathspecGroups(candidate, config.areas).every((group) => !group.some((spec) => spec.includes(',exclude)'))),
    );
    ui.showStagingPreview({
      label,
      paths: plainAreas ? target.paths : fresh.map((entry) => entry.path.text),
      files: fresh.map(describe),
      partial: partial.map(describe),
      stagedOutside,
    });

    let toStage = fresh;
    if (partial.length > 0 && target.explicit) {
      toStage = pending;
      logger.info(`${partial.length} chosen file(s) were partially staged; their remaining changes are staged too.`);
    } else if (partial.length > 0) {
      const includePartial = options.yes
        ? Boolean(options.includePartial)
        : await ui.choosePartialHandling({ count: partial.length });
      if (includePartial) toStage = pending;
      else if (partial.length > 0) {
        logger.info(`${partial.length} partially staged file(s) are left exactly as they are.`);
      }
    }
    if (toStage.length === 0) {
      logger.info('Nothing else to stage.');
      if (target.kind !== 'all') remember(stagedInTarget.size);
      return ExitCode.OK;
    }

    const confirmed = options.yes ? true : await ui.confirmStaging({ label, count: toStage.length });
    if (!confirmed) throw new UserCancelledError('Cancelled. Nothing was staged.');

    if (config.staging?.mode === 'isolated') {
      // Isolated staging areas: each file goes to its component's own index; Git's shared
      // index is not touched.
      const groups = await new ComponentRouter(repo, config).route(toStage.map((entry) => entry.path.text), { to: area ? area.name : undefined });
      for (const [name, files] of groups) await new StagingStore(repo).stage(name, files);
      logger.success(
        `Staged into component staging areas: ${[...groups].map(([name, files]) => `${name} (${files.length})`).join(', ')}`,
      );
      logger.hint('Other staging areas were not touched. Next: git commit');
      return ExitCode.OK;
    }
    await repo.index.stage(toStage);
    toStageList = toStage;

    const count = toStage.length;
    logger.success(`Successfully staged ${label} changes. (${count} file${count === 1 ? '' : 's'})`);
    remember(count);
    if (area) logger.info(`Selected scope: ${area.scope}`);
    if (stagedOutside.length > 0) {
      logger.warn(
        `${stagedOutside.length} previously staged file(s) outside "${label}" are still staged. "git commit" will ask which component to commit; the others stay staged.`,
      );
    }
    logger.hint('Next: git commit');
    return ExitCode.OK;
  }
}

/**
 * Stage chosen hunks: the user picks modified tracked files, then Git's own interactive
 * patch mode (`git add --patch`) asks hunk by hunk. Nothing else is staged.
 */
async function stageHunks({ repo, config, ui, logger }, pending) {
  const candidates = pending.filter(
    (entry) => (entry.kind === 'changed' || entry.kind === 'renamed') && entry.y === 'M',
  );
  if (candidates.length === 0) {
    logger.info('No modified tracked files: hunks can only be chosen in files Git already tracks.');
    logger.hint('Use "Choose files…" for new files. Nothing was staged.');
    return ExitCode.OK;
  }
  const picked = await ui.selectHunkFiles({ files: candidates.map((entry) => entry.path.text) });
  if (picked.length === 0) throw new UserCancelledError('No file selected. Nothing was staged.');
  if (config.staging?.mode === 'isolated') {
    const groups = await new ComponentRouter(repo, config).route(picked);
    for (const [name, files] of groups) await new StagingStore(repo).stage(name, files, { patch: true });
    logger.success(`Chose hunks into: ${[...groups.keys()].join(', ')}`);
    logger.hint('Review with "git-workflow staged <component> --diff", then: git commit');
    return ExitCode.OK;
  }
  const result = await repo.git.interactive(['--literal-pathspecs', 'add', '--patch', '--', ...picked]);
  if (result.code !== 0) {
    throw new WorkflowError(`"git add --patch" exited with code ${result.code}.`, {
      hint: 'Hunks you had already accepted stay staged; check with "git diff --staged".',
      exitCode: result.code,
    });
  }
  const nowStaged = new Set((await repo.index.stagedFiles()).map((file) => file.path.text));
  const stagedPicked = picked.filter((file) => nowStaged.has(file));
  if (stagedPicked.length === 0) {
    logger.info('No hunk was staged.');
    return ExitCode.OK;
  }
  try {
    new SelectionStore(repo).save(SelectionStore.create({
        repositoryId: repo.id,
        branch: await repo.currentBranch(),
        head: await repo.headCommit(),
        area: 'selection',
        scope: null,
        fileCount: stagedPicked.length,
        label: selectionLabel({ files: stagedPicked }),
        paths: stagedPicked,
      }));
  } catch (error) {
    logger.warn(`Could not save the selection (${error.message}).`);
  }
  logger.success(`Staged the chosen hunks of ${stagedPicked.length} file(s).`);
  logger.hint('Review with "git diff --staged", then: git commit');
  return ExitCode.OK;
}
