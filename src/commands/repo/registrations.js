import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ConfigFile } from '../../config/config-file.js';
import { mainDirectory, parseMatch, registerCommand } from '../../config/repositories.js';
import { GitClient } from '../../git/git-client.js';
import { Repository } from '../../git/repository.js';
import { ExitCode, NotARepositoryError, WorkflowError } from '../../utils/errors.js';

function isDirectory(file) {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Finding registrations (the files in ~/.git-workflow/config/repositories/) by
 * repository, by name or by the directory of a repository that no longer exists.
 */
export class Registrations {
  #services;

  /** @param {import('../../config/services.js').WorkflowServices} services */
  constructor(services) {
    this.#services = services;
  }

  /** The name of a registration: its file name without ".conf". */
  static nameOf(file) {
    return path.basename(file, '.conf');
  }

  files() {
    return this.#services.registry.files();
  }

  /** The registration file with this name, or undefined. */
  byName(name) {
    return this.files().find((file) => Registrations.nameOf(file) === name.replace(/\.conf$/, ''));
  }

  /**
   * Registrations whose "path:" directories all no longer exist: candidates for a
   * repository that was moved. Read without Git (synchronous, for error hints).
   * @returns {{ name: string, paths: string[] }[]}
   */
  orphaned() {
    const env = this.#services.env;
    const found = [];
    for (const file of this.files()) {
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      // "match = path:/dir", or quoted by Git when the path has spaces: match = "path:/my dir".
      const paths = [...text.matchAll(/^\s*match\s*=\s*(.+?)\s*$/gim)]
        .map((match) => match[1].replace(/^"(.*)"$/, '$1').replace(/\\(["\\])/g, '$1'))
        .map((value) => parseMatch(value, env))
        // Expanded like the registration lookup does ("path:~/work/app"), never the raw text.
        .filter((match) => match.kind === 'path')
        .map((match) => match.value);
      if (paths.length && !paths.some((dir) => existsSync(dir))) found.push({ name: Registrations.nameOf(file), paths });
    }
    return found;
  }

  /** The error shown when a repository has no registration. */
  notRegistered(dir) {
    const { home } = this.#services;
    const moved = this.orphaned()
      .map((entry) => `\n  → Moved from ${entry.paths[0]}? Keep its settings and staged changes: ${registerCommand(dir)} --from ${entry.name}`)
      .join('');
    return new WorkflowError(`This repository is not registered with git-workflow: ${dir}`, {
      exitCode: ExitCode.USAGE,
      hint: `Register it (the configuration is stored in ${home.display(home.repositoriesDir)}, never in the repository):\n    ${registerCommand(dir)}${moved}`,
    });
  }

  /** Open the repository at `dir`; errors explain what is wrong with the path. */
  async open(dir) {
    if (!existsSync(dir)) {
      throw new WorkflowError(`Path does not exist: ${dir}`, {
        exitCode: ExitCode.USAGE,
        hint: 'Pass the directory of an existing Git repository.',
      });
    }
    if (!isDirectory(dir)) {
      throw new WorkflowError(`Not a directory: ${dir}`, {
        exitCode: ExitCode.USAGE,
        hint: 'Pass the directory of an existing Git repository.',
      });
    }
    try {
      return await Repository.open(new GitClient({ cwd: dir, env: this.#services.env }));
    } catch (error) {
      if (error instanceof NotARepositoryError) {
        throw new WorkflowError(`Not a Git repository: ${dir}`, {
          exitCode: ExitCode.NOT_A_REPOSITORY,
          hint: 'Pass the directory of an existing Git repository (or create one with "git init").',
        });
      }
      throw error;
    }
  }

  /**
   * Find the registration that `target` names: a repository directory (default: the
   * current directory), a registration name from "repo list", or the path of a
   * registered repository that no longer exists.
   *
   * @param {string | undefined} target
   * @param {string} cwd
   * @returns {Promise<{ file: string, matchedBy: string | null, repo: Repository | null }>}
   */
  async locate(target, cwd) {
    if (target !== undefined && !target.includes('/') && target !== '.' && target !== '..') {
      const byName = this.byName(target);
      if (byName && !existsSync(path.resolve(cwd, target))) return { file: byName, matchedBy: null, repo: null };
    }

    const dir = path.resolve(cwd, target ?? '.');
    if (existsSync(dir)) {
      const repo = await this.open(dir);
      const match = await this.#services.registry.find(repo);
      if (!match) throw this.notRegistered(mainDirectory(repo));
      return { file: match.file, matchedBy: match.matchedBy, repo };
    }

    const found = await this.#matchingPath(dir);
    if (found.length === 1) return { ...found[0], repo: null };
    if (found.length > 1) {
      throw new WorkflowError(`More than one registration names ${dir}.`, {
        hint: `Pass a registration name instead: ${found.map((entry) => Registrations.nameOf(entry.file)).join(', ')}`,
      });
    }
    throw new WorkflowError(`No registered repository or registration named "${target}".`, {
      exitCode: ExitCode.USAGE,
      hint: 'Run "git-workflow repo list" to see the registered repositories.',
    });
  }

  /** Every registration file whose "path:" match equals `dir` (used when the directory is gone). */
  async #matchingPath(dir) {
    const git = this.#services.homeGit();
    const found = [];
    for (const file of this.files()) {
      let parsed;
      try {
        parsed = await ConfigFile.read(git, file, 'repository');
      } catch {
        continue;
      }
      for (const line of parsed.matches) {
        const match = parseMatch(line, this.#services.env);
        if (match.kind === 'path' && match.value === dir) {
          found.push({ file, matchedBy: `path:${dir}` });
          break;
        }
      }
    }
    return found;
  }
}
