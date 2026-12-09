import { describe, expect, it } from 'vitest';
import { groupByArea } from '../../src/workflow/area-detector.js';
import { filesOutsideArea, resolveScope } from '../../src/workflow/scope-resolver.js';

const AREAS = [
  { name: 'frontend', paths: ['frontend/'], scope: 'frontend' },
  { name: 'backend', paths: ['backend/'], scope: 'backend' },
  { name: 'api', paths: ['backend/api/'], scope: 'backend' },
  { name: 'shared', paths: ['shared/'], scope: 'common' },
  { name: 'shared-ui', paths: ['shared/ui/'], scope: 'ui' },
];

/** Simulate Git's matching with simple prefixes (the real code asks Git). */
function analyse(paths) {
  const items = paths.map((text) => ({ path: { text } }));
  const matches = new Map(
    AREAS.map((area) => [
      area.name,
      new Set(paths.filter((p) => area.paths.some((prefix) => p.startsWith(prefix)))),
    ]),
  );
  return groupByArea(items, matches, AREAS);
}

describe('scope resolution from staged files', () => {
  it('detects the single area that contains every file', () => {
    expect(resolveScope(analyse(['frontend/a.js', 'frontend/b/c.js']))).toMatchObject({
      kind: 'detected',
      scope: 'frontend',
    });
  });

  it('treats overlapping areas with the same scope as one scope', () => {
    expect(resolveScope(analyse(['backend/api/x.js']))).toMatchObject({
      kind: 'detected',
      scope: 'backend',
    });
  });

  it('asks when overlapping areas have different scopes', () => {
    const result = resolveScope(analyse(['shared/ui/button.js']));
    expect(result.kind).toBe('multiple');
    expect(result.candidates.map((a) => a.name).sort()).toEqual(['shared', 'shared-ui']);
  });

  it('asks when files span several areas, most files first', () => {
    const result = resolveScope(analyse(['frontend/a.js', 'backend/b.js', 'backend/c.js']));
    expect(result).toMatchObject({ kind: 'multiple', unassignedCount: 0 });
    expect(result.candidates.map((a) => a.name)).toEqual(['backend', 'frontend']);
  });

  it('asks when some files are outside every area', () => {
    expect(resolveScope(analyse(['frontend/a.js', 'README.md']))).toMatchObject({
      kind: 'multiple',
      unassignedCount: 1,
    });
  });

  it('reports unassigned and empty states', () => {
    expect(resolveScope(analyse(['README.md']))).toEqual({ kind: 'unassigned' });
    expect(resolveScope(analyse([]))).toEqual({ kind: 'empty' });
  });

  it('lists files outside a selected area', () => {
    const outside = filesOutsideArea(analyse(['backend/a.js', 'frontend/b.js', 'x.md']), 'backend');
    expect(outside.map((f) => f.path.text)).toEqual(['frontend/b.js', 'x.md']);
  });
});
