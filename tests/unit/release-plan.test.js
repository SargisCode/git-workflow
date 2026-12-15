import { describe, expect, it } from 'vitest';
import { formatVersion, parseCommit, parseVersion, prependChangelog, renderNotes, suggestBump } from '../../src/workflow/release-plan.js';

const commit = (message, short = 'abc1234') => parseCommit({ sha: `${short}${'0'.repeat(33)}`, short, message });

describe('release plan', () => {
  it('parses Conventional Commits, including breaking changes', () => {
    expect(commit('feat(api): add login')).toMatchObject({ type: 'feat', scope: 'api', description: 'add login', breaking: false, conventional: true });
    expect(commit('fix!: drop old flag')).toMatchObject({ type: 'fix', breaking: true, breakingNotes: [] });
    expect(commit('refactor: move code\n\nBody text.\n\nBREAKING CHANGE: config moved to\n  config/app.json\nRefs: #4')).toMatchObject({ type: 'refactor', breaking: true, breakingNotes: ['config moved to config/app.json'] });
    expect(commit('Update readme')).toMatchObject({ type: null, conventional: false, description: 'Update readme' });
  });

  it('reads versions with or without a v and per component', () => {
    expect(parseVersion('v1.2.3')).toMatchObject({ prefix: 'v', major: 1, minor: 2, patch: 3 });
    expect(parseVersion('1.2.3')).toMatchObject({ prefix: '', major: 1 });
    expect(parseVersion('v1.2.3-beta.1')).toBeNull();
    expect(parseVersion('web@2.0.0')).toBeNull();
    expect(parseVersion('web@2.0.0', 'web')).toMatchObject({ prefix: 'web@', major: 2 });
    expect(parseVersion('v1.0.0', 'web')).toBeNull();
    expect(formatVersion(parseVersion('web@v2.1.0', 'web'))).toBe('web@v2.1.0');
  });

  it('suggests the bump from the most important change', () => {
    const v = parseVersion('v1.4.2');
    expect(suggestBump(v, [commit('fix: a'), commit('docs: b')])).toMatchObject({ level: 'patch', next: 'v1.4.3' });
    expect(suggestBump(v, [commit('fix: a'), commit('feat: b', 'bbb1111')])).toMatchObject({ level: 'minor', next: 'v1.5.0', reasons: [{ short: 'bbb1111' }] });
    expect(suggestBump(v, [commit('feat!: c')])).toMatchObject({ level: 'major', next: 'v2.0.0' });
    expect(suggestBump(v, [commit('chore: d'), commit('docs: e')])).toMatchObject({ level: null, next: null });
    expect(suggestBump(parseVersion('0.3.1'), [commit('feat!: c')])).toMatchObject({ level: 'minor', next: '0.4.0', preStable: true });
    expect(suggestBump(null, [commit('fix: first')])).toMatchObject({ next: 'v0.1.0', first: true });
  });

  it('writes grouped notes with GitHub links, and adds them to a changelog', () => {
    const links = { commits: 'https://github.com/acme/shop/commit', pulls: 'https://github.com/acme/shop/pull', compare: 'https://github.com/acme/shop/compare' };
    const notes = renderNotes({
      version: 'v1.5.0',
      date: '2026-12-15',
      previous: 'v1.4.2',
      links,
      commits: [commit('feat(cart): save carts (#12)', 'aaa1111'), commit('fix: rounding', 'bbb2222'), commit('chore: bump deps', 'ccc3333'), commit('refactor!: rename option\n\nBREAKING CHANGE: use `size` instead of `width`', 'ddd4444')],
    });
    expect(notes).toBe(
      [
        '## [v1.5.0](https://github.com/acme/shop/compare/v1.4.2...v1.5.0) (2026-12-15)',
        '',
        '### Breaking changes',
        '',
        '- use `size` instead of `width` ([ddd4444](https://github.com/acme/shop/commit/ddd4444000000000000000000000000000000000))',
        '',
        '### Features',
        '',
        '- **cart:** save carts ([#12](https://github.com/acme/shop/pull/12)) ([aaa1111](https://github.com/acme/shop/commit/aaa1111000000000000000000000000000000000))',
        '',
        '### Fixes',
        '',
        '- rounding ([bbb2222](https://github.com/acme/shop/commit/bbb2222000000000000000000000000000000000))',
        '',
        '### Other changes',
        '',
        '- rename option ([ddd4444](https://github.com/acme/shop/commit/ddd4444000000000000000000000000000000000))',
        '',
      ].join('\n'),
    );
    expect(renderNotes({ version: '1.0.1', date: 'd', commits: [commit('chore: x')] })).toBe('## 1.0.1 (d)\n\n- Maintenance only.\n');
    expect(prependChangelog('', '## v2\n')).toBe('# Changelog\n\n## v2\n');
    expect(prependChangelog('# Changelog\n\n## v1\n', '## v2\n')).toBe('# Changelog\n\n## v2\n\n## v1\n');
  });
});
