import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WorkflowError } from '../utils/errors.js';
import {
  DEFAULT_COMMIT_TYPES,
  IGNORED_DIRECTORIES,
  PACKAGE_FILES,
  RESERVED_AREA_NAMES,
} from './defaults.js';
import { MODES, formatRepositoryConfig, mergeSettings } from './format.js';
import { displayPath, globalConfigFile, repositoriesDir } from './home.js';
import {
  findRepositoryConfig,
  mainDirectory,
  readConfigFile,
  repositoryFileName,
  repositoryIdentity,
} from './repositories.js';
import { validateConfig } from './schema.js';

function isDirectory(file) {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Expand the simple workspace patterns npm/yarn/pnpm use ("apps/*", "tools/cli"). */
function expandWorkspaces(root, patterns) {
  const directories = [];
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.startsWith('!')) continue;
    const clean = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
    if (clean.endsWith('/*') && !clean.slice(0, -2).includes('*')) {
      const parent = clean.slice(0, -2);
      const absolute = path.join(root, parent);
      if (!isDirectory(absolute)) continue;
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          !IGNORED_DIRECTORIES.includes(entry.name)
        ) {
          directories.push(`${parent}/${entry.name}`);
        }
      }
    } else if (!clean.includes('*') && isDirectory(path.join(root, clean))) {
      directories.push(clean);
    }
  }
  return [...new Set(directories)].sort();
}

function readWorkspaces(root) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
    return Array.isArray(workspaces) ? workspaces : [];
  } catch {
    return [];
  }
}

const toAreaName = (value) =>
  value
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 50);

/**
 * Build a configuration object from the repository layout:
 *   - one area per npm/yarn workspace (named after its directory),
 *   - one area per other top-level directory,
 *   - a "package" area for package.json and lockfiles in the root.
 *
 * @param {string} root
 */
export function detectConfig(root) {
  const areas = {};
  const add = (name, paths) => {
    let candidate = toAreaName(name);
    if (!candidate || RESERVED_AREA_NAMES.includes(candidate.toLowerCase()))
      candidate = `${candidate || 'area'}-dir`;
    let unique = candidate;
    for (let n = 2; areas[unique]; n += 1) unique = `${candidate}-${n}`;
    areas[unique] = { paths, scope: unique };
  };

  const workspaces = expandWorkspaces(root, readWorkspaces(root));
  for (const workspace of workspaces) add(path.posix.basename(workspace), [`${workspace}/`]);

  const workspaceParents = new Set(workspaces.map((workspace) => workspace.split('/')[0]));
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (
      !entry.isDirectory() ||
      entry.name.startsWith('.') ||
      IGNORED_DIRECTORIES.includes(entry.name)
    )
      continue;
    if (workspaceParents.has(entry.name)) continue;
    add(entry.name, [`${entry.name}/`]);
  }

  const packageFiles = PACKAGE_FILES.filter((name) => existsSync(path.join(root, name)));
  if (packageFiles.length > 0 && !areas.package)
    areas.package = { paths: packageFiles, scope: 'package' };

  return { areas, commit: { types: [...DEFAULT_COMMIT_TYPES] } };
}

/** GIT_WORKFLOW_MODE for this session; undefined when unset or not recognised. */
export function modeFromEnv(env) {
  const value = (env.GIT_WORKFLOW_MODE ?? '').trim().toLowerCase();
  if (['off', '0', 'false', 'disabled'].includes(value)) return 'off';
  if (['on', 'always', '1', 'true'].includes(value)) return 'on';
  return MODES.includes(value) ? value : undefined;
}

/** The global defaults file, or null when it does not exist. */
export async function loadGlobalConfig(git, env) {
  const file = globalConfigFile(env);
  if (!existsSync(file)) return null;
  return readConfigFile(git, file, 'global');
}

/**
 * Load the configuration for a repository. Nothing is read from inside the repository
 * except its layout (to detect areas when no areas are configured).
 *
 *   ~/.git-workflow/config/global/config        defaults
 *   ~/.git-workflow/config/repositories/*.conf  the file whose "match" fits this repository
 *
 * @param {import('../git/repository.js').Repository} repo
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<{ config: import('./schema.js').WorkflowConfig, source: 'file' | 'detected',
 *   file: string | null, globalFile: string | null, matchedBy: string | null,
 *   mode: 'on' | 'configured' | 'off', configured: boolean }>}
 */
export async function loadConfig(repo, { env = process.env } = {}) {
  const global = await loadGlobalConfig(repo.git, env);
  const match = await findRepositoryConfig(repo, env);
  const settings = mergeSettings(global?.settings ?? {}, match?.settings ?? {});
  if (!match?.hasAreas) settings.areas = detectConfig(repo.root).areas;
  const config = validateConfig(settings, {
    source: match ? displayPath(match.file, env) : 'configuration',
  });
  return {
    config,
    source: match?.hasAreas ? 'file' : 'detected',
    file: match?.file ?? null,
    globalFile: global?.file ?? null,
    matchedBy: match?.matchedBy ?? null,
    mode: modeFromEnv(env) ?? match?.mode ?? global?.mode ?? 'configured',
    configured: Boolean(match),
  };
}

/**
 * Propose a repository configuration from the repository layout (nothing is written).
 * @param {import('../git/repository.js').Repository} repo
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 */
export async function proposeConfig(repo, { env = process.env } = {}) {
  const detected = detectConfig(repo.root);
  const identity = await repositoryIdentity(repo);
  const matches = [`path:${displayPath(mainDirectory(repo), env)}`];
  const remote = identity.remotes.get('origin') ?? [...identity.remotes.values()][0];
  if (remote) matches.push(`remote:${remote}`);
  const settings = { areas: detected.areas };
  return {
    file: path.join(repositoriesDir(env), repositoryFileName(repo)),
    matches,
    settings,
    text: formatRepositoryConfig({
      matches,
      settings,
      comment:
        'git-workflow repository configuration.\n' +
        'Commit types and preferences default to ~/.git-workflow/config/global/config;\n' +
        'add [commit], [push], [state] or [workflow] sections here to override them.',
    }),
  };
}

/**
 * Write a proposed repository configuration. Never overwrites: the file is created with
 * the exclusive flag, so an existing file (even one created a moment ago) is kept.
 * @param {{ file: string, text: string }} proposal
 * @returns {string} The file that was written.
 */
export function writeConfig(proposal) {
  mkdirSync(path.dirname(proposal.file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(proposal.file, proposal.text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new WorkflowError(`${proposal.file} already exists; it was left unchanged.`, {
        hint: 'Edit it directly, then run "git-workflow config" to check it.',
      });
    }
    throw error;
  }
  return proposal.file;
}
