import { ConfigError } from '../utils/errors.js';

/**
 * Configuration files use Git's own config syntax, so they are read by Git itself
 * (`git config --file F --list -z`): no extra parser and no runtime beyond Git.
 *
 *   [repository]
 *       match = remote:github.com/acme/shop
 *   [area "frontend"]
 *       path = frontend/
 *       scope = web
 *   [commit]
 *       type = feat
 *       type = deploy: Deployment changes
 *       confirm = true
 *   [push]
 *       confirm = true
 *   [state]
 *       ttlHours = 24
 *   [workflow]
 *       mode = on
 *
 * Git lower-cases section and key names; subsection names (the area name) keep their case.
 */

const COMMIT_KEYS = {
  suggesttype: 'suggestType',
  confirm: 'confirm',
  allowcustomtype: 'allowCustomType',
  maxheaderlength: 'maxHeaderLength',
};
export const MODES = Object.freeze(['on', 'configured', 'off']);

const TRUE = ['true', 'yes', 'on', '1'];
const FALSE = ['false', 'no', 'off', '0', ''];

/** Git-style boolean; anything else is returned unchanged so validation can report it. */
function toBoolean(value) {
  if (value === null) return true; // "[push] confirm" without "=" means true in Git
  const lower = value.toLowerCase();
  if (TRUE.includes(lower)) return true;
  if (FALSE.includes(lower)) return false;
  return value;
}

const toNumber = (value) => (value !== null && /^\d+(\.\d+)?$/.test(value) ? Number(value) : value);

/**
 * Parse `git config --list -z` output into [{ key, value }]. Keys look like
 * "area.frontend.path"; value is null for a key written without "=".
 * @param {string} text
 */
export function parseConfigList(text) {
  const entries = [];
  for (const record of text.split('\0')) {
    if (record === '') continue;
    const newline = record.indexOf('\n');
    entries.push(
      newline === -1
        ? { key: record, value: null }
        : { key: record.slice(0, newline), value: record.slice(newline + 1) },
    );
  }
  return entries;
}

/** Split "area.web.app.path" into section "area", subsection "web.app", name "path". */
function splitKey(key) {
  const first = key.indexOf('.');
  const last = key.lastIndexOf('.');
  return {
    section: key.slice(0, first).toLowerCase(),
    subsection: first === last ? null : key.slice(first + 1, last),
    name: key.slice(last + 1).toLowerCase(),
  };
}

/**
 * Turn config entries into the settings object that validateConfig() checks.
 *
 * @param {{ key: string, value: string | null }[]} entries
 * @param {{ file: string, kind: 'global' | 'repository' }} where
 * @returns {{ settings: object, matches: string[], mode: string | undefined, hasAreas: boolean }}
 */
export function entriesToSettings(entries, { file, kind }) {
  const problems = [];
  const settings = {};
  const matches = [];
  let mode;
  const types = [];
  const areas = {};
  const section = (name) => (settings[name] ??= {});
  const requireValue = (key, value) => {
    if (value === null) {
      problems.push(`${key}: needs a value ("${key.split('.').pop()} = ...").`);
      return false;
    }
    return true;
  };

  for (const { key, value } of entries) {
    const { section: name, subsection, name: field } = splitKey(key);
    const unknown = (allowed) =>
      problems.push(`${key}: unknown setting.${allowed ? ` Allowed: ${allowed}.` : ''}`);

    if (name === 'area') {
      if (kind === 'global') {
        problems.push(`${key}: areas belong in a repository file, not in the global file.`);
        continue;
      }
      if (subsection === null) {
        problems.push(`${key}: write areas as [area "name"].`);
        continue;
      }
      const area = (areas[subsection] ??= { paths: [] });
      if (field === 'path') {
        if (requireValue(key, value)) area.paths.push(value);
      } else if (field === 'scope' || field === 'description') {
        if (requireValue(key, value)) area[field] = value;
      } else unknown('path, scope, description');
      continue;
    }
    if (subsection !== null) {
      unknown();
      continue;
    }
    if (name === 'repository') {
      if (kind === 'global') {
        problems.push(`${key}: [repository] belongs in a repository file.`);
      } else if (field === 'match') {
        if (requireValue(key, value)) matches.push(value.trim());
      } else unknown('match');
    } else if (name === 'workflow') {
      if (field !== 'mode') unknown('mode');
      else if (value !== null && MODES.includes(value.toLowerCase())) mode = value.toLowerCase();
      else problems.push(`${key}: must be one of ${MODES.join(', ')} (got ${JSON.stringify(value)}).`);
    } else if (name === 'commit') {
      if (field === 'type') {
        if (requireValue(key, value)) {
          const separator = value.indexOf(':');
          types.push(
            separator === -1
              ? value.trim()
              : {
                  type: value.slice(0, separator).trim(),
                  description: value.slice(separator + 1).trim(),
                },
          );
        }
      } else if (COMMIT_KEYS[field]) {
        section('commit')[COMMIT_KEYS[field]] =
          field === 'maxheaderlength' ? toNumber(value) : toBoolean(value);
      } else unknown(`type, ${Object.values(COMMIT_KEYS).join(', ')}`);
    } else if (name === 'push') {
      if (field === 'confirm') section('push').confirm = toBoolean(value);
      else unknown('confirm');
    } else if (name === 'state') {
      if (field === 'ttlhours') section('state').ttlHours = toNumber(value);
      else unknown('ttlHours');
    } else if (name === 'staging') {
      if (field === 'mode') section('staging').mode = value === null ? value : value.toLowerCase();
      else unknown('mode');
    } else {
      unknown(
        kind === 'global'
          ? 'sections [commit], [push], [state], [staging], [workflow]'
          : 'sections [repository], [area "name"], [commit], [push], [state], [staging], [workflow]',
      );
    }
  }

  if (types.length > 0) section('commit').types = types;
  const hasAreas = Object.keys(areas).length > 0;
  if (hasAreas) settings.areas = areas;
  if (kind === 'repository' && matches.length === 0) {
    problems.push('[repository] match: at least one "match = ..." line is required.');
  }
  if (problems.length > 0) {
    throw new ConfigError(`Invalid ${file} (${problems.length} problem${problems.length === 1 ? '' : 's'}).`, {
      problems,
      hint: 'See "Configuration" in ~/.git-workflow/README.md.',
    });
  }
  return { settings, matches, mode, hasAreas };
}

/**
 * Merge global and repository settings: each key of the repository file wins; a
 * repository list of commit types replaces the global list.
 */
export function mergeSettings(global, repository) {
  const merged = { ...global, ...repository };
  for (const name of ['commit', 'push', 'state', 'staging']) {
    if (global[name] || repository[name]) merged[name] = { ...global[name], ...repository[name] };
  }
  return merged;
}

/** Quote a value for a Git config file. */
function quote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9._\-/:@~+]+$/.test(text)) return text;
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
}

/**
 * Write a repository configuration in Git config syntax.
 * @param {{ matches: string[], settings: object, comment?: string }} input
 */
export function formatRepositoryConfig({ matches, settings, comment }) {
  const lines = [];
  if (comment) for (const line of comment.split('\n')) lines.push(`# ${line}`.trimEnd());
  lines.push('[repository]');
  for (const match of matches) lines.push(`\tmatch = ${quote(match)}`);
  for (const [name, area] of Object.entries(settings.areas ?? {})) {
    lines.push(`[area ${JSON.stringify(name)}]`);
    for (const entry of area.paths ?? []) lines.push(`\tpath = ${quote(entry)}`);
    if (area.scope !== undefined) lines.push(`\tscope = ${quote(area.scope)}`);
    if (area.description !== undefined) lines.push(`\tdescription = ${quote(area.description)}`);
  }
  const commit = settings.commit ?? {};
  const commitLines = [];
  for (const entry of commit.types ?? []) {
    commitLines.push(
      typeof entry === 'string' || !entry.description
        ? `\ttype = ${quote(typeof entry === 'string' ? entry : entry.type)}`
        : `\ttype = ${quote(`${entry.type}: ${entry.description}`)}`,
    );
  }
  for (const key of Object.values(COMMIT_KEYS)) {
    if (commit[key] !== undefined) commitLines.push(`\t${key} = ${quote(commit[key])}`);
  }
  if (commitLines.length) lines.push('[commit]', ...commitLines);
  if (settings.push?.confirm !== undefined) lines.push('[push]', `\tconfirm = ${settings.push.confirm}`);
  if (settings.state?.ttlHours !== undefined) lines.push('[state]', `\tttlHours = ${settings.state.ttlHours}`);
  if (settings.staging?.mode !== undefined) lines.push('[staging]', `\tmode = ${settings.staging.mode}`);
  if (settings.workflow?.mode !== undefined) lines.push('[workflow]', `\tmode = ${settings.workflow.mode}`);
  return `${lines.join('\n')}\n`;
}
