import { isStageable } from '../git/status.js';
import { areaPathspecGroups } from '../utils/paths.js';

export function isNestedRepository(entry) {
  return entry.kind === 'untracked' && entry.path.text.endsWith('/');
}

export function isPending(entry) {
  return (isStageable(entry) || entry.kind === 'unmerged') && !isNestedRepository(entry);
}

export function isPartiallyStaged(entry) {
  return (
    (entry.kind === 'changed' || entry.kind === 'renamed') && entry.x !== '.' && entry.y !== '.'
  );
}

export function groupByArea(items, matches, areas) {
  const files = items.map((item) => ({
    ...item,
    areas: areas
      .filter((area) => matches.get(area.name)?.has(item.path.text))
      .map((area) => area.name),
  }));
  const byArea = areas.map((area) => ({
    area,
    files: files.filter((file) => file.areas.includes(area.name)),
  }));
  return {
    files,
    byArea,
    unassigned: files.filter((file) => file.areas.length === 0),
    present: byArea.filter((group) => group.files.length > 0),
  };
}

export async function analyzeStaged(repo, areas) {
  const staged = await repo.index.stagedFiles();
  const matches = new Map();
  for (const area of areas) {
    const inArea = new Set();
    if (staged.length > 0) {
      for (const pathspecs of areaPathspecGroups(area, areas)) {
        for (const file of await repo.index.stagedFiles(pathspecs)) inArea.add(file.path.text);
      }
    }
    matches.set(area.name, inArea);
  }
  return groupByArea(staged, matches, areas);
}

export async function analyzeWorkingTree(repo, areas) {
  const entries = await repo.index.status();
  const matches = new Map();
  for (const area of areas) {
    const inArea = new Set();
    if (entries.length > 0) {
      for (const pathspecs of areaPathspecGroups(area, areas)) {
        for (const entry of await repo.index.status(pathspecs)) inArea.add(entry.path.text);
      }
    }
    matches.set(area.name, inArea);
  }
  return groupByArea(entries, matches, areas);
}
