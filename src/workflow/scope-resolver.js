/**
 * Decide the commit scope from what is actually staged. Pure function.
 *
 *   - every staged file is inside one area (or several areas sharing one scope)
 *       → { kind: 'detected', scope }
 *   - staged files are spread over several areas, or some are outside every area
 *       → { kind: 'multiple', candidates }   (the user chooses)
 *   - no staged file is inside any configured area
 *       → { kind: 'unassigned' }             (custom scope or no scope)
 *
 * It never picks one of several possibilities on the user's behalf.
 *
 * @param {import('./area-detector.js').AreaAnalysis<any>} analysis
 * @returns {{ kind: 'empty' }
 *   | { kind: 'detected', scope: string, areas: import('../config/schema.js').Area[] }
 *   | { kind: 'multiple', candidates: import('../config/schema.js').Area[], unassignedCount: number }
 *   | { kind: 'unassigned' }}
 */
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

/**
 * Staged files that are not inside the named area.
 * @param {import('./area-detector.js').AreaAnalysis<any>} analysis
 * @param {string} areaName
 */
export function filesOutsideArea(analysis, areaName) {
  return analysis.files.filter((file) => !file.areas.includes(areaName));
}
