export const RESERVED_AREA_NAMES = Object.freeze(['all', 'cancel']);

export const COMMIT_TYPE_DESCRIPTIONS = Object.freeze({
  feat: 'New feature',
  fix: 'Bug fix',
  docs: 'Documentation',
  style: 'Code style changes',
  refactor: 'Code refactoring',
  perf: 'Performance improvement',
  test: 'Tests',
  build: 'Build system',
  ci: 'CI configuration',
  chore: 'Maintenance',
  revert: 'Revert previous changes',
});

export const DEFAULT_COMMIT_TYPES = Object.freeze(Object.keys(COMMIT_TYPE_DESCRIPTIONS));

export const DEFAULT_SETTINGS = Object.freeze({
  staging: Object.freeze({
    mode: 'shared',
  }),
  commit: Object.freeze({
    suggestType: true,
    confirm: true,
    allowCustomType: true,
    maxHeaderLength: 100,
  }),
  push: Object.freeze({
    confirm: true,
  }),
  state: Object.freeze({
    ttlHours: 24,
  }),
});

export const IGNORED_DIRECTORIES = Object.freeze([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'out',
  'tmp',
  'vendor',
]);

export const PACKAGE_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'bun.lockb',
  'bun.lock',
]);
