import { describe, expect, it } from 'vitest';
import { searchGroups, searchRepositories } from '../../desktop/renderer/js/repo-search.js';

const repositories = [
  { name: 'payments-api', path: '/work/shop/payments-api', branch: 'main', groups: ['Shop'] },
  { name: 'web', path: '/work/shop/web', branch: 'feature/checkout', groups: ['Shop'] },
  { name: 'api', path: '/work/blog/api', branch: 'develop', groups: ['Blog'] },
  { name: 'notes', path: '/home/me/notes', branch: null },
];

const names = (items) => items.map((item) => item.name);

describe('searchRepositories', () => {
  it('returns nothing for an empty query', () => {
    expect(searchRepositories(repositories, '   ')).toEqual([]);
  });

  it('matches names case-insensitively and puts exact and prefix matches first', () => {
    expect(names(searchRepositories(repositories, 'API'))).toEqual(['api', 'payments-api']);
  });

  it('matches folder paths, branches and group names', () => {
    expect(names(searchRepositories(repositories, 'checkout'))).toEqual(['web']);
    expect(names(searchRepositories(repositories, 'blog'))).toEqual(['api']);
    expect(names(searchRepositories(repositories, '/home/me'))).toEqual(['notes']);
  });

  it('requires every word to match somewhere', () => {
    expect(names(searchRepositories(repositories, 'shop api'))).toEqual(['payments-api']);
    expect(searchRepositories(repositories, 'shop develop')).toEqual([]);
  });
});

describe('searchGroups', () => {
  it('finds groups by the names of their repositories, after groups matched by name', () => {
    const groups = [
      { name: 'Blog', repositories: [{ name: 'api' }] },
      { name: 'API tools', repositories: [{ name: 'cli' }] },
      { name: 'Shop', repositories: [{ name: 'web' }] },
    ];
    expect(searchGroups(groups, 'api').map((group) => group.name)).toEqual(['API tools', 'Blog']);
    expect(searchGroups([{ name: 'Shop', repositories: [{ name: 'payments' }] }], 'shop payments').map((group) => group.name)).toEqual(['Shop']);
  });

  it('matches group names', () => {
    expect(searchGroups([{ name: 'Shop' }, { name: 'Blog' }], 'sh').map((group) => group.name)).toEqual(['Shop']);
    expect(searchGroups([{ name: 'Shop' }], '')).toEqual([]);
  });
});
