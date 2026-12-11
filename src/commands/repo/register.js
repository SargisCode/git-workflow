import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { formatRepositoryConfig } from '../../config/format.js';
import { ConfigFile } from '../../config/config-file.js';
import { LayoutDetector } from '../../config/layout-detector.js';
import { ConfigLoader } from '../../config/loader.js';
import { mainDirectory, parseMatch, repositoryFileName, shellQuote } from '../../config/repositories.js';
import { StagingRelocation } from '../../staging/relocation.js';
import { ExitCode, UsageError, UserCancelledError, WorkflowError } from '../../utils/errors.js';
import { warnAboutAreaPaths } from './area-paths.js';
import { RegistrationEdits, RegistrationEditor } from './editor.js';
import { nameOf, RepoSubcommand } from './subcommand.js';

/**
 * The linked worktrees of a moved repository, as Git still records them: a worktree inside
 * the old directory moved along with it (`to` is its new place), one elsewhere stayed
 * where it was. Only worktrees that exist at their new place are returned.
 * @returns {Promise<{ oldRoot: string, from: string, to: string }[]>}
 */
async function linkedWorktrees(main, oldPaths, root) {
  const result = await main.git.run(['worktree', 'list', '--porcelain']);
  if (result.code !== 0) return [];
  const listed = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  const found = [];
  for (const from of listed.slice(1)) {
    for (const oldRoot of oldPaths) {
      const inside = from.startsWith(`${oldRoot}${path.sep}`);
      const to = inside ? path.join(root, path.relative(oldRoot, from)) : from;
      if (!existsSync(to)) continue;
      found.push({ oldRoot, from, to: realpathSync(to) });
    }
  }
  return found;
}

/**
 * git-workflow repo register [<path>] [--from <name>]: create a registration for a
 * repository, or (--from) point the registration of a moved repository at its new place.
 */
export class RegisterSubcommand extends RepoSubcommand {
  static id = 'register';

  async run(target, options) {
    const { cwd, ui } = this.context;
    const { logger } = this;
    const repo = await this.registrations.open(path.resolve(cwd, target ?? '.'));
    const root = mainDirectory(repo);
    const home = this.home.root;

    if (home === root || home.startsWith(`${root}${path.sep}`)) {
      throw new WorkflowError(
        `The git-workflow directory ${home} is inside this repository; registering it would write into the repository.`,
        { hint: 'Set GIT_WORKFLOW_HOME to a directory outside the repository.' },
      );
    }

    const existing = await this.services.registry.find(repo);
    if (existing?.matchedBy.startsWith('path:')) {
      throw new WorkflowError(
        `This repository is already registered: ${this.display(existing.file)} (${existing.matchedBy}). Nothing was changed.`,
        {
          hint: `View it with "git-workflow repo show ${nameOf(existing.file)}", change it with "git-workflow repo update ${nameOf(existing.file)} ...".`,
        },
      );
    }

    if (options.from) {
      const ignored = [
        ['--area', options.areas?.length],
        ['--scope', options.scopes?.length],
        ['--description', options.descriptions?.length],
        ['--type', options.types?.length],
        ['--set', options.set?.length],
        ['--unset', options.unset?.length],
        ['--no-detect', options.noDetect],
      ]
        .filter(([, used]) => used)
        .map(([flag]) => flag);
      if (ignored.length) {
        throw new UsageError(`--from keeps the old registration's settings; it cannot be combined with ${ignored.join(', ')}.`, {
          hint: 'Move the registration first, then change it with "git-workflow repo update".',
        });
      }
      return this.#relocate(repo, root, options.from, options);
    }
    if (repo.root !== root) logger.info(`${repo.root} is a linked worktree; registering its main working tree.`);
    logger.info(`Git root: ${root}`);
    if (existing) {
      logger.warn(
        `${this.display(existing.file)} currently applies through ${existing.matchedBy}; the new path registration will take precedence for this repository.`,
      );
    }

    const edits = RegistrationEdits.fromOptions(options);
    const areas = edits.areas.size > 0 || options.noDetect ? {} : new LayoutDetector().detect(repo.root).areas;
    const text = formatRepositoryConfig({
      matches: [`path:${root}`],
      settings: { areas },
      comment:
        'git-workflow repository registration (created by "git-workflow repo register").\n' +
        'Commit types and preferences default to ~/.git-workflow/config/global/config;\n' +
        'change this file with "git-workflow repo update" or "git config --file <this file>".',
    });

    let file = path.join(this.home.repositoriesDir, repositoryFileName(repo));
    for (let n = 2; existsSync(file); n += 1) {
      file = path.join(this.home.repositoriesDir, repositoryFileName(repo).replace(/\.conf$/, `-${n}.conf`));
    }
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const prepared = await new RegistrationEditor(this.services, repo.git).prepare({
      target: file,
      text,
      edits,
      existingAreas: Object.keys(areas),
    });

    const finalText = readFileSync(prepared.temp, 'utf8');
    ui.showConfigProposal({
      config: { areas: prepared.parsed.settings.areas ?? {} },
      file: this.display(file),
      text: finalText,
      heading: edits.areas.size > 0 ? 'Project areas:' : undefined,
    });
    if (!prepared.parsed.hasAreas) {
      logger.warn('No project areas are configured; areas will be detected from the layout. Add some with "git-workflow repo update --area NAME=PATH".');
    }
    const accepted = options.yes ? true : await ui.confirmWriteConfig();
    if (!accepted) {
      rmSync(prepared.temp, { force: true });
      throw new UserCancelledError('Nothing was written.');
    }
    try {
      ConfigLoader.write({ file, text: finalText });
    } finally {
      rmSync(prepared.temp, { force: true });
    }
    logger.success(`Registered ${root}`);
    await warnAboutAreaPaths(repo, prepared.config?.areas ?? [], logger);
    logger.log(`  Registration: ${nameOf(file)}`);
    logger.log(`  File:         ${this.display(file)}`);
    logger.hint('The repository itself was not changed. "git add ." / "git commit" / "git push" now use this configuration.');
    return ExitCode.OK;
  }

  /**
   * "repo register --from <name>": the repository was moved or renamed. The old
   * registration (settings, areas) is pointed at the new directory, and staging areas
   * stored for the old directory are attached to the new one.
   */
  async #relocate(repo, root, name, options) {
    const { ui } = this.context;
    const { logger } = this;
    const env = this.services.env;
    const file = this.registrations.byName(name);
    if (!file) {
      throw new UsageError(`Unknown registration "${name}".`, { hint: 'See "git-workflow repo list".' });
    }
    const git = this.services.homeGit();
    const parsed = await ConfigFile.read(git, file, 'repository');
    const oldPaths = parsed.matches
      .map((line) => parseMatch(line, env))
      .filter((match) => match.kind === 'path')
      .map((match) => match.value);
    if (oldPaths.length === 0) {
      throw new WorkflowError(`"${name}" is not registered by directory (${parsed.matches.join(', ')}); there is nothing to move.`);
    }
    const alive = oldPaths.filter((dir) => existsSync(dir));
    if (alive.length) {
      throw new WorkflowError(`"${name}" still belongs to an existing directory: ${alive.join(', ')}. Nothing was changed.`, {
        hint: 'Use --from only for a repository that was moved or renamed. For a second repository, run "git-workflow repo register" without --from.',
      });
    }
    const accepted = options.yes
      ? true
      : await ui.confirmMoveRegistration({ name: nameOf(file), from: oldPaths.join(', '), to: root });
    if (!accepted) throw new UserCancelledError('Nothing was changed.');

    // Everything that can fail runs before the registration changes, so a failed run can be
    // repeated with --from (the old directory is still the registration's path).
    // Staging areas belong to a working tree: the old main working tree's areas go to the new
    // main working tree (also when this command runs in a linked worktree), and each linked
    // worktree's areas go to that worktree. `root` is the git directory itself for a
    // submodule or a --separate-git-dir repository; the repository at hand is used then.
    let main = repo;
    if (repo.root !== root) {
      try {
        main = await this.registrations.open(root);
      } catch {
        main = repo;
      }
    }
    // A "path:" match may name the .git directory; staging areas are keyed by the working tree.
    const oldRoots = [...new Set(oldPaths.map((dir) => (path.basename(dir) === '.git' ? path.dirname(dir) : dir)))];
    const worktrees = await linkedWorktrees(main, oldRoots, main.root);
    const relocation = new StagingRelocation(main);
    const adopted = [];
    const blocked = [];
    for (const dir of oldRoots) {
      const result = relocation.adopt(dir, { worktrees: worktrees.filter((worktree) => worktree.oldRoot === dir) });
      adopted.push(...result.adopted);
      blocked.push(...result.blocked);
    }

    // Rewrite the registration on a copy, then replace it in one step.
    const temp = `${file}.${process.pid}.tmp`;
    copyFileSync(file, temp);
    try {
      for (const args of [
        ['--unset-all', 'repository.match', '^path:'],
        ['--add', 'repository.match', `path:${root}`],
      ]) {
        const result = await git.run(['config', '--file', temp, ...args]);
        if (result.code !== 0 && result.code !== 5) throw new WorkflowError(`Could not update ${file}: ${result.stderr.trim()}`);
      }
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    logger.success(`Moved registration ${name}: ${oldPaths.join(', ')} → ${root}`);
    if (adopted.length) logger.info(`Staged changes kept for: ${adopted.join(', ')} (see "git-workflow staged").`);
    for (const reason of blocked) logger.warn(`Staged changes of the old location were not attached: ${reason}.`);
    if (worktrees.length) {
      const moved = worktrees.filter((worktree) => worktree.from !== worktree.to).map((worktree) => shellQuote(worktree.to));
      logger.hint(
        `Linked worktrees still point to the old location. Repair them with Git: command git -C ${shellQuote(root)} worktree repair${moved.length ? ` ${moved.join(' ')}` : ''}`,
      );
    }
    logger.hint('The repository itself was not changed.');
    return ExitCode.OK;
  }
}
