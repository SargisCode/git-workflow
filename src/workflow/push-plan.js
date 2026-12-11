import { areaPathspecGroups, toExcludePathspec } from '../utils/paths.js';

export const OTHER = ':other';
export const OTHER_LABEL = '(other commits)';

const UNIT = '\x1f';
const RECORD = '\x1e';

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
    for (const sha of shas) bySha.get(sha)?.components.push(area.name);
  }
  const outside = await touching([':(top)', ...config.areas.flatMap((area) => area.paths.map(toExcludePathspec))]);
  for (const commit of commits) {
    commit.outside = outside.has(commit.sha) || commit.merge || commit.components.length === 0;
  }
  return commits;
}

export function groupsOf(commit) {
  return [...commit.components, ...(commit.outside ? [OTHER] : [])];
}

const labelOf = (key) => (key === OTHER ? OTHER_LABEL : key);

export function planPush(commits, key) {
  let last = -1;
  commits.forEach((commit, index) => {
    if (groupsOf(commit).includes(key)) last = index;
  });
  if (last === -1) return null;
  const reachable = ancestorsOf(commits, commits[last]);
  const published = commits.filter((commit) => reachable.has(commit.sha));
  const own = published.filter((commit) => groupsOf(commit).includes(key));
  const dependencies = published.filter((commit) => !groupsOf(commit).includes(key));
  const dependencyGroups = new Map();
  for (const commit of dependencies) {
    const label = commit.merge ? 'merge commit' : groupsOf(commit).map(labelOf).join(' + ');
    dependencyGroups.set(label, (dependencyGroups.get(label) ?? 0) + 1);
  }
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

export function describeGroups(groups) {
  return groups.map((group) => `${group.label} (${group.count})`).join(', ');
}

export function countGroups(commits, config) {
  return pushChoices(commits, config).map((choice) => ({ label: choice.label, count: choice.count }));
}
