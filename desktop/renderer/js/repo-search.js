function words(query) {
  return String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
}

function fields(item) {
  return [item.name, item.path, item.branch, item.upstream, ...(item.groups ?? [])].filter(Boolean).map((value) => String(value).toLowerCase());
}

function rank(item, terms) {
  const name = String(item.name ?? '').toLowerCase();
  const query = terms.join(' ');
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (terms.every((term) => name.includes(term))) return 3;
  return 4;
}

export function searchRepositories(items, query) {
  const terms = words(query);
  if (!terms.length) return [];
  return items
    .filter((item) => {
      const values = fields(item);
      return terms.every((term) => values.some((value) => value.includes(term)));
    })
    .map((item) => ({ item, score: rank(item, terms) }))
    .sort((a, b) => a.score - b.score || String(a.item.name).localeCompare(String(b.item.name)) || String(a.item.path).localeCompare(String(b.item.path)))
    .map(({ item }) => item);
}

export function searchGroups(groups, query) {
  const terms = words(query);
  if (!terms.length) return [];
  return groups
    .map((group) => {
      const name = group.name.toLowerCase();
      const members = (group.repositories ?? []).map((item) => String(typeof item === 'string' ? item : item.name).toLowerCase());
      const byName = terms.every((term) => name.includes(term));
      const byMember = !byName && terms.every((term) => name.includes(term) || members.some((member) => member.includes(term)));
      return { group, score: byName ? Number(!name.startsWith(terms.join(' '))) : 2, hit: byName || byMember };
    })
    .filter((entry) => entry.hit)
    .sort((a, b) => a.score - b.score || a.group.name.localeCompare(b.group.name))
    .map((entry) => entry.group);
}

export function groupNameMatches(group, query) {
  const terms = words(query);
  return terms.length > 0 && terms.every((term) => group.name.toLowerCase().includes(term));
}
