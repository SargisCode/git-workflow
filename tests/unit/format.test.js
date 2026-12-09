import { describe, expect, it } from 'vitest';
import {
  entriesToSettings,
  formatRepositoryConfig,
  mergeSettings,
  parseConfigList,
} from '../../src/config/format.js';
import { normalizeRemote, parseMatch } from '../../src/config/repositories.js';

const parse = (pairs, kind = 'repository') =>
  entriesToSettings(
    pairs.map(([key, value]) => ({ key, value })),
    { file: 'test.conf', kind },
  );

describe('git config format', () => {
  it('parses `git config --list -z` output, including keys without a value', () => {
    expect(parseConfigList('area.web.path\nfrontend/\0push.confirm\0a.b\nx\ny\0')).toEqual([
      { key: 'area.web.path', value: 'frontend/' },
      { key: 'push.confirm', value: null },
      { key: 'a.b', value: 'x\ny' },
    ]);
  });

  it('maps sections to settings with Git booleans, numbers and typed commit types', () => {
    const { settings, matches, mode } = parse([
      ['repository.match', 'path:/r'],
      ['area.Web.App.path', 'apps/web/'],
      ['area.Web.App.path', 'packages/ui/'],
      ['area.Web.App.scope', 'web'],
      ['commit.type', 'feat'],
      ['commit.type', 'deploy: Deployment changes'],
      ['commit.suggesttype', 'no'],
      ['commit.maxheaderlength', '72'],
      ['push.confirm', null],
      ['state.ttlhours', '1.5'],
      ['workflow.mode', 'Configured'],
    ]);
    expect(matches).toEqual(['path:/r']);
    expect(mode).toBe('configured');
    expect(settings).toEqual({
      areas: { 'Web.App': { paths: ['apps/web/', 'packages/ui/'], scope: 'web' } },
      commit: {
        types: ['feat', { type: 'deploy', description: 'Deployment changes' }],
        suggestType: false,
        maxHeaderLength: 72,
      },
      push: { confirm: true },
      state: { ttlHours: 1.5 },
    });
  });

  it('lists every problem: unknown keys, areas in the global file, missing match', () => {
    expect(() => parse([['area.x.paths', 'a/'], ['colour.ui', 'red']])).toThrow(/3 problems/);
    try {
      parse([['area.web.path', 'web/'], ['repository.match', 'path:/x'], ['workflow.mode', 'sometimes']], 'global');
    } catch (error) {
      expect(error.problems.join('\n')).toMatch(/areas belong in a repository file/);
      expect(error.problems.join('\n')).toMatch(/\[repository\] belongs in a repository file/);
      expect(error.problems.join('\n')).toMatch(/must be one of on, configured, off/);
    }
  });

  it('merges global and repository settings key by key', () => {
    expect(
      mergeSettings(
        { commit: { types: ['feat'], confirm: false }, push: { confirm: false } },
        { commit: { types: ['fix'] }, areas: { a: { paths: ['a/'] } } },
      ),
    ).toEqual({
      commit: { types: ['fix'], confirm: false },
      push: { confirm: false },
      areas: { a: { paths: ['a/'] } },
    });
  });

  it('writes files that round-trip, quoting values with spaces and quotes', () => {
    const text = formatRepositoryConfig({
      matches: ['path:/a dir/with "quotes"'],
      settings: { areas: { web: { paths: ['my app/'], scope: 'web' } }, push: { confirm: false } },
    });
    expect(text).toContain('\tmatch = "path:/a dir/with \\"quotes\\""');
    expect(text).toContain('[area "web"]');
  });
});

describe('repository matching', () => {
  it.each([
    ['git@github.com:Acme/Shop.git', 'github.com/acme/shop'],
    ['https://github.com/acme/shop', 'github.com/acme/shop'],
    ['https://user:secret-token@github.com/acme/shop.git/', 'github.com/acme/shop'],
    ['ssh://git@github.com:22/acme/shop.git', 'github.com/acme/shop'],
    ['ssh://git@gitlab.example.com/group/sub/repo.git', 'gitlab.example.com/group/sub/repo'],
    ['/srv/git/shop.git', '/srv/git/shop'],
    ['file:///srv/git/shop.git', '/srv/git/shop'],
  ])('normalizes %s', (url, expected) => {
    expect(normalizeRemote(url)).toBe(expected);
  });

  it('never keeps credentials from a remote URL', () => {
    expect(normalizeRemote('https://user:secret-token@host/x.git')).not.toContain('secret');
  });

  it('parses match lines and rejects invalid ones', () => {
    expect(parseMatch('root-commit:ABCDEF1')).toEqual({ kind: 'root-commit', value: 'abcdef1' });
    expect(parseMatch('remote:git@github.com:a/b.git')).toEqual({ kind: 'remote', value: 'github.com/a/b' });
    expect(parseMatch('path:relative/dir').error).toMatch(/absolute/);
    expect(parseMatch('name:shop').error).toMatch(/use path:/);
    expect(parseMatch('root-commit:xyz').error).toMatch(/commit id/);
  });
});
