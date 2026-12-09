import { describe, expect, it } from 'vitest';
import { suggestCommitType } from '../../src/workflow/commit-suggester.js';

const TYPES = [
  'feat',
  'fix',
  'docs',
  'style',
  'refactor',
  'perf',
  'test',
  'build',
  'ci',
  'chore',
  'revert',
];
const files = (...specs) =>
  specs.map((spec) => {
    const [status, text, score] = spec.split(':');
    return { status, score: score ? Number(score) : undefined, path: { text } };
  });
const suggest = (input) => suggestCommitType({ types: TYPES, ...input });

describe('commit type suggestions', () => {
  it.each([
    [['M:docs/guide.md', 'A:README.md'], 'docs'],
    [['M:LICENSE'], 'docs'],
    [['M:backend/tests/auth.test.js', 'A:frontend/src/__tests__/App.jsx'], 'test'],
    [['M:src/app.spec.ts'], 'test'],
    [['M:.github/workflows/ci.yml'], 'ci'],
    [['M:package.json', 'M:package-lock.json'], 'build'],
    [['M:Dockerfile', 'M:apps/web/vite.config.js'], 'build'],
  ])('%j → %s', (paths, type) => {
    expect(suggest({ files: files(...paths) })?.type).toBe(type);
  });

  it('suggests refactor for pure renames and style for whitespace-only edits', () => {
    expect(suggest({ files: files('R:src/new.js:100', 'R:src/b.js:100') })?.type).toBe('refactor');
    expect(suggest({ files: files('R:src/new.js:87') })).toBeNull();
    expect(suggest({ files: files('M:src/a.js'), whitespaceOnly: true })?.type).toBe('style');
    expect(suggest({ files: files('A:src/a.js'), whitespaceOnly: true })).toBeNull();
  });

  it.each([
    ['fix/login', 'fix'],
    ['bugfix/JIRA-12-crash', 'fix'],
    ['hotfix-1.2.1', 'fix'],
    ['feature/authentication', 'feat'],
    ['feat_search', 'feat'],
    ['chore/deps', 'chore'],
  ])('uses the branch prefix of %s → %s', (branch, type) => {
    expect(suggest({ files: files('M:src/a.js'), branch })).toEqual({
      type,
      reason: expect.stringContaining(`"${branch}"`),
    });
  });

  it('prefers file evidence over the branch name', () => {
    expect(suggest({ files: files('M:docs/a.md'), branch: 'fix/x' })?.type).toBe('docs');
  });

  it('makes no suggestion without evidence, for mixed changes, or for unconfigured types', () => {
    expect(suggest({ files: files('M:src/a.js'), branch: 'main' })).toBeNull();
    expect(suggest({ files: files('M:src/a.js'), branch: 'sargis/wip' })).toBeNull();
    expect(suggest({ files: files('M:docs/a.md', 'M:src/a.js') })).toBeNull();
    expect(suggest({ files: [] })).toBeNull();
    expect(suggestCommitType({ files: files('M:docs/a.md'), types: ['feat', 'fix'] })).toBeNull();
  });

  it('always explains the suggestion', () => {
    expect(suggest({ files: files('M:docs/a.md', 'M:docs/b.md') })).toEqual({
      type: 'docs',
      reason: 'all 2 staged files are documentation',
    });
  });
});
