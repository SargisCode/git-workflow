import { areaPathspecGroups, toExcludePathspec } from '../utils/paths.js';

/**
 * Component-based push planning.
 *
 * All components share one branch, so its history is a single chain: a commit can only
 * be published together with every unpushed commit before it (Git pushes a commit by
 * moving the remote branch to it, and a branch always contains the commit's ancestors).
 * History is never reordered or rewritten to avoid that. Instead, "push component X"
 * means: move the remote branch to X's LAST unpushed commit, and say exactly which
 * earlier commits of OTHER components are published with it. Later commits stay unpushed.
 *
 * A commit belongs to every component whose files it changes, matched by Git itself
 * with the configured area paths (the same rules "git add" and "git commit" use).
 */

/** Group key for commits that belong to no component: merges, empty commits, files outside. */
export const OTHER = ':other';
export const OTHER_LABEL = '(other commits)';

const UNIT = '\x1f';
const RECORD = '\x1e';


/**
 * Unpushed commits, oldest first (parents before children).
 *
 * @param {import('../git/repository.js').Repository} repo
 * @param {import('../config/schema.js').WorkflowConfig} config
 * @param {string[]} exclude Revisions already on the remote, e.g. ["refs/remotes/origin/main"]
 *   or ["--remotes=origin"].
 * @returns {Promise<UnpushedCommit[]>}
 *
 * @typedef {object} UnpushedCommit
 * @property {string} sha
 * @property {string} short
 * @property {string} subject
 * @property {string[]} parents
 * @property {boolean} merge
 * @property {string[]} components Components (configuration order) whose files it changes.
 * @property {boolean} outside It also changes files outside every component (or none).
 */
export async function listUnpushedCommits(repo, config, exclude) {
  const range = ['HEAD', '--not', ...exclude];
  const raw = await repo.git.output(
    ['log', '--topo-order', '--reverse', `--format=%H${UNIT}%h${UNIT}%P${UNIT}%s${RECORD}`, ...range, '--'],
    { trim: false },
  );
  const commits = raw
    .split(RECORD)
    .map((record) => record.replace(/^\n/, ''))
    .filter(Boolean)
    .map((record) => {
      const [sha, short, parentList, subject] = record.split(UNIT);
      const parents = parentList.trim().split(' ').filter(Boolean);
      return {
        sha,
        short,
        subject,
        parents,
        merge: parents.length > 1,
        components: [],
        outside: false,
      };
    });
  if (commits.length === 0) return commits;

  const touching = async (pathspecs) =>
    new Set(
      (
        await repo.git.output(
          ['log', '--no-merges', '--full-history', '--format=%H', ...range, '--', ...pathspecs],
        )
      )
        .split('\n')
        .filter(Boolean),
    );
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  for (const area of config.areas) {
    const shas = new Set();
    for (const pathspecs of areaPathspecGroups(area, config.areas)) for (const sha of await touching(pathspecs)) shas.add(sha);
    // In log order (not query order), so commits list their components consistently.
    for (const sha of shas) bySha.get(sha)?.components.push(area.name);
  }
  const outside = await touching([':(top)', ...config.areas.flatMap((area) => area.paths.map(toExcludePathspec))]);
  for (const commit of commits) {
    commit.outside = outside.has(commit.sha) || commit.merge || commit.components.length === 0;
  }
  return commits;
}

/** Group keys a commit belongs to. */
export function groupsOf(commit) {
  return [...commit.components, ...(commit.outside ? [OTHER] : [])];
}

const labelOf = (key) => (key === OTHER ? OTHER_LABEL : key);

/**
 * Everything "push <key>" would do.
 * @param {UnpushedCommit[]} commits oldest first
 * @param {string} key component name or OTHER
 */
export function planPush(commits, key) {
  let last = -1;
  commits.forEach((commit, index) => {
    if (groupsOf(commit).includes(key)) last = index;
  });
  if (last === -1) return null;
  // Exactly the unpushed ancestors of the tip (and the tip) are published. In a history
  // with merged local branches, an earlier commit in the list is not always an ancestor.
  const reachable = ancestorsOf(commits, commits[last]);
  const published = commits.filter((commit) => reachable.has(commit.sha));
  const own = published.filter((commit) => groupsOf(commit).includes(key));
  const dependencies = published.filter((commit) => !groupsOf(commit).includes(key));
  /** Dependency commits grouped by what they contain: "front", "front + back", ... */
  const dependencyGroups = new Map();
  for (const commit of dependencies) {
    // A merge (typically from "git pull") is named as such: it is the usual reason why a
    // component cannot be pushed on its own.
    const label = commit.merge ? 'merge commit' : groupsOf(commit).map(labelOf).join(' + ');
    dependencyGroups.set(label, (dependencyGroups.get(label) ?? 0) + 1);
  }
  /** The selected component's commits that also change other components. */
  const shared = own.filter((commit) => groupsOf(commit).length > 1);
  return {
    key,
    label: labelOf(key),
    tip: commits[last],
    published,
    own,
    dependencies,
    dependencyGroups: [...dependencyGroups].map(([label, count]) => ({ label, count })),
    shared: shared.map((commit) => ({
      commit,
      others: groupsOf(commit).filter((other) => other !== key).map(labelOf),
    })),
    remaining: commits.filter((commit) => !reachable.has(commit.sha)),
  };
}

/** Shas of `tip` and of its ancestors among `commits` (the unpushed commits). */
function ancestorsOf(commits, tip) {
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  const seen = new Set();
  const pending = [tip.sha];
  while (pending.length) {
    const sha = pending.pop();
    const commit = bySha.get(sha);
    if (!commit || seen.has(sha)) continue;
    seen.add(sha);
    pending.push(...commit.parents);
  }
  return seen;
}

/**
 * Menu entries: every component with unpushed commits, in configuration order (never in
 * commit order), then commits that belong to no component.
 * @param {UnpushedCommit[]} commits
 * @param {import('../config/schema.js').WorkflowConfig} config
 */
export function pushChoices(commits, config) {
  const keys = [...config.areas.map((area) => area.name), OTHER];
  return keys
    .map((key) => planPush(commits, key))
    .filter(Boolean)
    .map((plan) => ({
      name: plan.key,
      label: plan.label,
      count: plan.own.length,
      dependencyGroups: plan.dependencyGroups,
      dependencyCount: plan.dependencies.length,
      tip: plan.tip.sha,
    }));
}

/** Short text such as "front (1), back (2)". */
export function describeGroups(groups) {
  return groups.map((group) => `${group.label} (${group.count})`).join(', ');
}

/** Per-group counts of a list of commits. */
export function countGroups(commits, config) {
  return pushChoices(commits, config).map((choice) => ({ label: choice.label, count: choice.count }));
}
