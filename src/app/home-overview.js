import { GroupOverview } from './group-overview.js';

const ORDER = { attention: 0, error: 1, missing: 2, sync: 3 };

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export function attentionReasons(item) {
  if (item.state === 'missing') return ['Folder missing'];
  if (item.state === 'error') return [item.error];
  const reasons = [];
  if (item.operation) reasons.push(`${item.operation[0].toUpperCase()}${item.operation.slice(1)} in progress`);
  if (item.changes?.conflicted) reasons.push(plural(item.changes.conflicted, 'conflict'));
  if (item.ahead) reasons.push(`${plural(item.ahead, 'commit')} to push`);
  if (item.behind) reasons.push(`${plural(item.behind, 'commit')} to pull`);
  if (item.forecast) reasons.push(`Will conflict with ${item.forecast.target} (${plural(item.forecast.files, 'file')})`);
  return reasons;
}

export class HomeOverview {
  #overview;

  constructor({ overview }) {
    this.#overview = overview;
  }

  async describe({ groups = [], recent = [], registered = [] }) {
    const dirs = [...new Set([...recent, ...registered.map((entry) => entry.path), ...groups.flatMap((group) => group.repositories)])];
    const inspected = await this.#overview.inspectAll(dirs);
    const byPath = new Map(inspected.map((item) => [item.path, item]));
    const attention = inspected
      .map((item) => ({ ...item, reasons: attentionReasons(item) }))
      .filter((item) => item.reasons.length)
      .sort((a, b) => (ORDER[a.state] ?? 9) - (ORDER[b.state] ?? 9) || a.name.localeCompare(b.name));
    return {
      groups: groups.map((group) => {
        const items = group.repositories.map((dir) => byPath.get(dir));
        return {
          name: group.name,
          summary: GroupOverview.summarize(items),
          repositories: items.map(({ name, path, state, branch }) => ({ name, path, state, branch: branch ?? null })),
        };
      }),
      recent: recent.map((dir) => byPath.get(dir)),
      registered: registered.map((entry) => ({ ...byPath.get(entry.path), registration: entry.name })),
      attention,
      repositories: inspected.map((item) => ({ ...item, groups: groups.filter((group) => group.repositories.includes(item.path)).map((group) => group.name) })),
      totals: {
        repositories: dirs.length,
        groups: groups.length,
        attention: attention.length,
        changes: inspected.filter((item) => item.state === 'changes').length,
      },
    };
  }
}
