import { UsageError } from '../utils/errors.js';
import { areaPathspecGroups } from '../utils/paths.js';
import { pathMatches } from '../workflow/selection.js';

const literal = (file) => (file === '' ? ':(top)' : `:(top,literal)${file}`);

/**
 * Decides which component staging area each changed file belongs to.
 *
 * Membership comes from the configured areas, matched by Git itself (literal paths,
 * directories, globs). Nothing is tied to particular directory names. A file must belong
 * to exactly one area, unless the user names the area with --to; files outside every
 * area (root files, .github/, ...) are never routed silently.
 */
export class ComponentRouter {
  #repo;
  #config;

  /**
   * @param {import('../git/repository.js').Repository} repo
   * @param {import('../config/schema.js').WorkflowConfig} config
   */
  constructor(repo, config) {
    this.#repo = repo;
    this.#config = config;
  }

  /**
   * Changed files (worktree differs from HEAD, or untracked) under the given pathspecs.
   * @param {string[]} pathspecs
   */
  async changedPaths(pathspecs) {
    const head = await this.#repo.headCommit();
    const list = async (args) => (await this.#repo.git.output(args, { trim: false })).split('\0').filter(Boolean);
    const tracked = head
      ? await list(['diff', 'HEAD', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', '--', ...pathspecs])
      : await list(['ls-files', '-z', '--cached', '--', ...pathspecs]);
    const untracked = await list(['ls-files', '-z', '--others', '--exclude-standard', '--', ...pathspecs]);
    return new Set([...tracked, ...untracked]);
  }

  /**
   * Group the files under `paths` by component.
   *
   * @param {string[]} paths repository-relative ("" = whole repository)
   * @param {{ to?: string, staged?: { name: string, files: string[] }[] }} [options]
   *   staged: files already staged per area, so that re-staging a file whose change was
   *   reverted in the working tree still reaches its area.
   * @returns {Promise<Map<string, string[]>>} area name → files
   */
  async route(paths, { to, staged = [] } = {}) {
    const areas = this.#config.areas;
    const wanted = await this.changedPaths(paths.map(literal));
    const stagedArea = new Map();
    for (const { name, files } of staged) {
      for (const file of files) {
        if (paths.some((entry) => pathMatches(file, entry))) {
          wanted.add(file);
          if (!stagedArea.has(file)) stagedArea.set(file, name);
        }
      }
    }
    const groups = new Map();
    if (wanted.size === 0) return groups;

    if (to !== undefined) {
      if (!areas.some((area) => area.name === to)) {
        throw new UsageError(`Unknown component "${to}".`, {
          hint: `Components: ${areas.map((area) => area.name).join(', ') || '(none configured)'}.`,
        });
      }
      groups.set(to, [...wanted].sort());
      return groups;
    }

    const membership = new Map([...wanted].map((file) => [file, []]));
    for (const area of areas) {
      const inArea = new Set();
      for (const pathspecs of areaPathspecGroups(area, areas)) {
        for (const file of await this.changedPaths(pathspecs)) inArea.add(file);
      }
      for (const file of wanted) if (inArea.has(file)) membership.get(file).push(area.name);
    }
    const unassigned = [];
    const ambiguous = [];
    for (const [file, owners] of membership) {
      const target = owners.length === 1 ? owners[0] : stagedArea.get(file);
      if (!target) (owners.length === 0 ? unassigned : ambiguous).push({ file, areas: owners });
      else groups.set(target, [...(groups.get(target) ?? []), file]);
    }
    if (unassigned.length || ambiguous.length) {
      const lines = [
        ...unassigned.map(({ file }) => `    ${file}  (in no component)`),
        ...ambiguous.map(({ file, areas: owners }) => `    ${file}  (in ${owners.join(' and ')})`),
      ];
      throw new UsageError(
        `${lines.length} file(s) cannot be assigned to exactly one component; nothing was staged:\n${lines.slice(0, 15).join('\n')}`,
        {
          hint:
            'Stage them into a component explicitly with "--to <component>", or give them a component of their own, e.g.:\n' +
            '    git-workflow repo update --area shared=package.json,.github/',
        },
      );
    }
    for (const [name, files] of groups) groups.set(name, files.sort());
    return groups;
  }
}
