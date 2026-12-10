import { ConfigError } from '../utils/errors.js';
import { validateRepoPath } from '../utils/paths.js';
import { SCOPE_PATTERN, TYPE_PATTERN } from '../workflow/commit-builder.js';
import {
  COMMIT_TYPE_DESCRIPTIONS,
  DEFAULT_COMMIT_TYPES,
  DEFAULT_SETTINGS,
  RESERVED_AREA_NAMES,
} from './defaults.js';

const AREA_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TOP_LEVEL_KEYS = ['$schema', 'areas', 'commit', 'push', 'state', 'staging', 'commitTypes'];
const AREA_KEYS = ['paths', 'scope', 'description'];

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const show = (value) => JSON.stringify(value);

/**
 * @typedef {object} Area
 * @property {string} name Menu label and key in "areas".
 * @property {string[]} paths Repository-relative paths (directories end with "/").
 * @property {string} scope Conventional Commit scope used for this area.
 * @property {string} [description]
 *
 * @typedef {object} WorkflowConfig
 * @property {Area[]} areas
 * @property {{ types: { type: string, description: string }[], suggestType: boolean,
 *   confirm: boolean, allowCustomType: boolean, maxHeaderLength: number }} commit
 * @property {{ confirm: boolean }} push
 * @property {{ ttlHours: number }} state
 */

function checkUnknownKeys(object, allowed, where, problems) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key))
      problems.push(
        `${where}${key}: unknown setting. Allowed: ${allowed.filter((k) => k !== '$schema').join(', ')}.`,
      );
  }
}

function validateAreas(raw, problems) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) {
    problems.push(
      'areas: must be an object that maps area names to { "paths": [...], "scope": "..." }.',
    );
    return [];
  }
  const areas = [];
  for (const [name, value] of Object.entries(raw)) {
    const where = `areas.${name}`;
    if (!AREA_NAME_PATTERN.test(name)) {
      problems.push(
        `${where}: area names may contain letters, digits, ".", "_" and "-" and must start with a letter or digit.`,
      );
      continue;
    }
    if (RESERVED_AREA_NAMES.includes(name.toLowerCase())) {
      problems.push(
        `${where}: "${name}" is reserved for the built-in menu entry; choose another name.`,
      );
      continue;
    }
    if (!isPlainObject(value)) {
      problems.push(
        `${where}: must be an object like { "paths": ["${name}/"], "scope": "${name}" }.`,
      );
      continue;
    }
    checkUnknownKeys(value, AREA_KEYS, `${where}.`, problems);

    const paths = value.paths;
    if (!Array.isArray(paths) || paths.length === 0) {
      problems.push(
        `${where}.paths: must be a non-empty array of repository-relative paths, e.g. ["${name}/"].`,
      );
      continue;
    }
    let pathsValid = true;
    paths.forEach((entry, index) => {
      const error = validateRepoPath(entry);
      if (error) {
        problems.push(`${where}.paths[${index}]: ${error} (got ${show(entry)}).`);
        pathsValid = false;
      }
    });
    if (new Set(paths).size !== paths.length) {
      problems.push(`${where}.paths: contains duplicate entries.`);
      pathsValid = false;
    }

    const scope = value.scope ?? name;
    if (typeof scope !== 'string' || !SCOPE_PATTERN.test(scope)) {
      problems.push(
        `${where}.scope: must be a word like "frontend" (letters, digits, ".", "_", "-", "/"), got ${show(value.scope)}.`,
      );
      continue;
    }
    if (value.description !== undefined && typeof value.description !== 'string') {
      problems.push(`${where}.description: must be a string.`);
      continue;
    }
    if (!pathsValid) continue;
    areas.push({
      name,
      paths: [...paths],
      scope,
      ...(value.description ? { description: value.description } : {}),
    });
  }
  return areas;
}

function validateCommitTypes(raw, problems, key = 'commit.types') {
  if (raw === undefined) {
    return DEFAULT_COMMIT_TYPES.map((type) => ({
      type,
      description: COMMIT_TYPE_DESCRIPTIONS[type],
    }));
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(
      `${key}: must be a non-empty array, e.g. ["feat", "fix"] or [{ "type": "feat", "description": "New feature" }].`,
    );
    return [];
  }
  const types = [];
  raw.forEach((entry, index) => {
    const where = `${key}[${index}]`;
    const type = typeof entry === 'string' ? entry : isPlainObject(entry) ? entry.type : undefined;
    if (typeof type !== 'string' || !TYPE_PATTERN.test(type)) {
      problems.push(
        `${where}: commit types must be lowercase words like "feat" (got ${show(entry)}).`,
      );
      return;
    }
    if (isPlainObject(entry)) {
      checkUnknownKeys(entry, ['type', 'description'], `${where}.`, problems);
      if (entry.description !== undefined && typeof entry.description !== 'string') {
        problems.push(`${where}.description: must be a string.`);
        return;
      }
    }
    if (types.some((existing) => existing.type === type)) {
      problems.push(`${where}: duplicate commit type "${type}".`);
      return;
    }
    const description =
      (isPlainObject(entry) && entry.description) || COMMIT_TYPE_DESCRIPTIONS[type] || '';
    types.push({ type, description });
  });
  return types;
}

function validateSection(raw, name, spec, problems, extraKeys = []) {
  const defaults = DEFAULT_SETTINGS[name];
  if (raw === undefined) return { ...defaults };
  if (!isPlainObject(raw)) {
    problems.push(`${name}: must be an object.`);
    return { ...defaults };
  }
  checkUnknownKeys(raw, [...Object.keys(spec), ...extraKeys], `${name}.`, problems);
  const result = { ...defaults };
  for (const [key, check] of Object.entries(spec)) {
    if (raw[key] === undefined) continue;
    const error = check(raw[key]);
    if (error) problems.push(`${name}.${key}: ${error} (got ${show(raw[key])}).`);
    else result[key] = raw[key];
  }
  return result;
}

const positiveInteger = (min, max) => (value) =>
  Number.isInteger(value) && value >= min && value <= max
    ? null
    : `must be an integer between ${min} and ${max}`;
const positiveNumber = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? null
    : 'must be a positive number';
const boolean = (value) => (typeof value === 'boolean' ? null : 'must be true or false');
const stagingMode = (value) =>
  value === 'shared' || value === 'isolated' ? null : 'must be "shared" or "isolated"';

/**
 * Validate a parsed configuration object and fill in defaults.
 *
 * @param {unknown} raw
 * @param {{ source?: string }} [options]
 * @returns {WorkflowConfig}
 * @throws {ConfigError} listing every problem found.
 */
export function validateConfig(raw, { source = 'configuration' } = {}) {
  const problems = [];
  if (!isPlainObject(raw)) {
    throw new ConfigError(`Invalid ${source}: expected a settings object.`);
  }
  checkUnknownKeys(raw, TOP_LEVEL_KEYS, '', problems);
  const commitSection = isPlainObject(raw.commit) ? raw.commit : {};
  if (raw.commitTypes !== undefined && commitSection.types !== undefined) {
    problems.push(
      'commitTypes: use only "commit.types" (top-level "commitTypes" is the older spelling).',
    );
  }
  const typesKey = commitSection.types !== undefined ? 'commit.types' : 'commitTypes';
  const config = {
    areas: validateAreas(raw.areas, problems),
    commit: {
      ...validateSection(
        raw.commit,
        'commit',
        {
          suggestType: boolean,
          confirm: boolean,
          allowCustomType: boolean,
          maxHeaderLength: positiveInteger(20, 500),
        },
        problems,
        ['types'],
      ),
      types: validateCommitTypes(commitSection.types ?? raw.commitTypes, problems, typesKey),
    },
    push: validateSection(raw.push, 'push', { confirm: boolean }, problems),
    state: validateSection(raw.state, 'state', { ttlHours: positiveNumber }, problems),
    staging: validateSection(raw.staging, 'staging', { mode: stagingMode }, problems),
  };

  const scopes = new Map();
  for (const area of config.areas) {
    if (scopes.has(area.scope)) {
      // Allowed, but two areas sharing a scope is usually a copy-paste mistake.
      config.warnings ??= [];
      config.warnings.push(
        `Areas "${scopes.get(area.scope)}" and "${area.name}" share the scope "${area.scope}".`,
      );
    } else {
      scopes.set(area.scope, area.name);
    }
  }

  if (problems.length > 0) {
    throw new ConfigError(
      `Invalid ${source} (${problems.length} problem${problems.length === 1 ? '' : 's'}).`,
      {
        problems,
        hint: 'Fix the listed settings (see "Configuration" in ~/.git-workflow/README.md).',
      },
    );
  }
  return config;
}
