/** Built-in menu entries that cannot be used as area names. */
export const RESERVED_AREA_NAMES = Object.freeze(['all', 'cancel']);

/** Descriptions shown next to well-known Conventional Commit types. */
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

/** Defaults for every optional setting. */
export const DEFAULT_SETTINGS = Object.freeze({
  staging: Object.freeze({
    /**
     * shared:   one staging area (Git's index), as in plain Git.
     * isolated: one independent staging area per project area (component).
     */
    mode: 'shared',
  }),
  commit: Object.freeze({
    /** Suggest a likely type from the staged files and branch name. */
    suggestType: true,
    /** Ask "Create commit?" after the preview. */
    confirm: true,
    /** Offer a "custom" entry in the type menu. */
    allowCustomType: true,
    /** Longest allowed header ("type(scope): description"). */
    maxHeaderLength: 100,
  }),
  push: Object.freeze({
    /** Ask before pushing. */
    confirm: true,
  }),
  state: Object.freeze({
    /** A saved area selection older than this is ignored. */
    ttlHours: 24,
  }),
});

/** Directories never offered as auto-detected areas. */
export const IGNORED_DIRECTORIES = Object.freeze([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'out',
  'tmp',
  'vendor',
]);

/** Lockfiles grouped with package.json in the auto-detected "package" area. */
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
