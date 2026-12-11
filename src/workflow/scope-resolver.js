export function resolveScope(analysis) {
  if (analysis.files.length === 0) return { kind: 'empty' };
  const covering = analysis.present.filter((group) => group.files.length === analysis.files.length);
  const scopes = [...new Set(covering.map((group) => group.area.scope))];
  if (scopes.length === 1) {
    return { kind: 'detected', scope: scopes[0], areas: covering.map((group) => group.area) };
  }
  if (analysis.present.length === 0) return { kind: 'unassigned' };
  const candidates = [...analysis.present]
    .sort((a, b) => b.files.length - a.files.length)
    .map((group) => group.area);
  return { kind: 'multiple', candidates, unassignedCount: analysis.unassigned.length };
}

export function filesOutsideArea(analysis, areaName) {
  return analysis.files.filter((file) => !file.areas.includes(areaName));
}
