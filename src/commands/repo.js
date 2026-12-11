import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mergeSettings, formatRepositoryConfig } from '../config/format.js';
import { ConfigLoader, modeFromEnv } from '../config/loader.js';
import { mainDirectory, parseMatch, registerCommand, repositoryFileName, RepositoryRegistry, shellQuote } from '../config/repositories.js';
import { validateConfig } from '../config/schema.js';
import { GitClient } from '../git/git-client.js';
import { Repository } from '../git/repository.js';
import {
  ExitCode,
  NotARepositoryError,
  UsageError,
  UserCancelledError,
  WorkflowError,
} from '../utils/errors.js';
import { runConfig } from './config.js';
import { isGlobPath, plainPath, toPathspec } from '../utils/paths.js';
import { WorkflowHome } from '../config/home.js';
import { LayoutDetector } from '../config/layout-detector.js';
import { ConfigFile } from '../config/config-file.js';
import { StagingRelocation } from '../staging/relocation.js';

/**
 * Registrations whose "path:" directories all no longer exist: candidates for a
 * repository that was moved. Read without Git (synchronous, for error hints).
 * @returns {{ name: string, paths: string[] }[]}
 */
function orphanedRegistrations(env) {
  const found = [];
  for (const file of new RepositoryRegistry({ env }).files()) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // "match = path:/dir", or quoted by Git when the path has spaces: match = "path:/my dir".
    const paths = [...text.matchAll(/^\s*match\s*=\s*(.+?)\s*$/gim)]
      .map((match) => match[1].replace(/^"(.*)"$/, '$1').replace(/\\(["\\])/g, '$1'))
      .map((value) => parseMatch(value, env))
      // Expanded like the registration lookup does ("path:~/work/app"), never the raw text.
      .filter((match) => match.kind === 'path')
      .map((match) => match.value);
    if (paths.length && !paths.some((dir) => existsSync(dir))) found.push({ name: path.basename(file, '.conf'), paths });
  }
  return found;
}

/**
 * git-workflow repo <register|list|show|update|unregister>
 *
 * Manages repository registrations: the files in ~/.git-workflow/config/repositories/.
 * A registration is an ordinary repository configuration file whose "match" line is
 * "path:<absolute root of the main working tree>", so it also covers linked worktrees.
 * Nothing is ever written into, or removed from, a registered repository.
 */

export const REPO_SUBCOMMANDS = Object.freeze(['register', 'list', 'show', 'update', 'unregister']);

/** Settings that --set / --unset may change, by lower-cased key. */
const SETTINGS = Object.freeze({
  'commit.suggesttype': 'commit.suggestType',
  'commit.allowcustomtype': 'commit.allowCustomType',
  'commit.confirm': 'commit.confirm',
  'commit.maxheaderlength': 'commit.maxHeaderLength',
  'push.confirm': 'push.confirm',
  'state.ttlhours': 'state.ttlHours',
  'workflow.mode': 'workflow.mode',
  'staging.mode': 'staging.mode',
});

const nameOf = (file) => path.basename(file, '.conf');

// --- option parsing -----------------------------------------------------------------

/** Split "name=value" (the first "=" separates). */
function splitPair(option, text) {
  const separator = text.indexOf('=');
  const name = separator === -1 ? '' : text.slice(0, separator).trim();
  const value = separator === -1 ? '' : text.slice(separator + 1).trim();
  if (!name || !value) {
    throw new UsageError(`--${option} expects NAME=VALUE (got ${JSON.stringify(text)}).`);
  }
  if (/[\n\r]/.test(name) || /[\n\r]/.test(value)) {
    throw new UsageError(`--${option}: line breaks are not allowed (${JSON.stringify(text)}).`);
  }
  return { name, value };
}

function settingKey(option, key) {
  const canonical = SETTINGS[key.trim().toLowerCase()];
  if (!canonical) {
    throw new UsageError(`--${option}: "${key}" cannot be changed here.`, {
      hint: `Allowed: ${Object.values(SETTINGS).join(', ')}${option === 'unset' ? ', commit.type' : ''}. Areas use --area/--scope/--description/--remove-area; commit types use --type.`,
    });
  }
  return canonical;
}

/**
 * Turn the command-line options into a list of edits.
 * @param {RepoOptions} options
 */
export function parseEdits(options = {}) {
  const areas = new Map();
  for (const text of options.areas ?? []) {
    const { name, value } = splitPair('area', text);
    const paths = value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (paths.length === 0) throw new UsageError(`--area ${name}: at least one path is required.`);
    areas.set(name, [...(areas.get(name) ?? []), ...paths]);
  }
  const fields = [];
  for (const [option, field] of [
    ['scopes', 'scope'],
    ['descriptions', 'description'],
  ]) {
    for (const text of options[option] ?? []) {
      const { name, value } = splitPair(field, text);
      fields.push({ area: name, field, value });
    }
  }
  const set = [];
  for (const text of options.set ?? []) {
    const { name, value } = splitPair('set', text);
    set.push({ key: settingKey('set', name), value });
  }
  const unset = [];
  for (const key of options.unset ?? []) {
    unset.push(key.trim().toLowerCase() === 'commit.type' ? 'commit.type' : settingKey('unset', key));
  }
  const types = (options.types ?? []).map((type) => type.trim()).filter(Boolean);
  const removeAreas = [...new Set(options.removeAreas ?? [])];
  for (const name of removeAreas) {
    if (areas.has(name)) throw new UsageError(`Area "${name}" is both added (--area) and removed (--remove-area).`);
  }
  return { areas, fields, set, unset, types, removeAreas };
}

const hasEdits = (edits) =>
  edits.areas.size + edits.fields.length + edits.set.length + edits.unset.length + edits.types.length + edits.removeAreas.length > 0;

// --- applying edits with "git config --file" ------------------------------------------

async function gitConfig(git, file, args, { allowMissing = false } = {}) {
  const result = await git.run(['config', '--file', file, ...args]);
  // 5: "--unset" of a key that is not set.
  if (result.code === 0 || (allowMissing && result.code === 5)) return result;
  throw new WorkflowError(
    `Could not update the configuration (git config ${args.join(' ')}): ${result.stderr.trim() || `exit code ${result.code}`}`,
  );
}

/**
 * Apply the edits to `file` (a temporary copy). Area sections that do not exist yet are
 * created; an existing area keeps its scope unless --scope changes it.
 */
async function applyEdits(git, file, edits, existingAreas) {
  const known = new Set(existingAreas);
  for (const name of edits.removeAreas) {
    if (!known.has(name)) {
      throw new UsageError(`There is no area "${name}" to remove.`, {
        hint: known.size ? `Configured areas: ${[...known].join(', ')}` : 'This registration has no areas.',
      });
    }
    await gitConfig(git, file, ['--remove-section', `area.${name}`]);
    known.delete(name);
  }
  for (const [name, paths] of edits.areas) {
    const isNew = !known.has(name);
    await gitConfig(git, file, ['--unset-all', `area.${name}.path`], { allowMissing: true });
    for (const entry of paths) await gitConfig(git, file, ['--add', `area.${name}.path`, entry]);
    if (isNew && !edits.fields.some((edit) => edit.area === name && edit.field === 'scope')) {
      await gitConfig(git, file, [`area.${name}.scope`, name]);
    }
    known.add(name);
  }
  for (const { area, field, value } of edits.fields) {
    if (!known.has(area)) {
      throw new UsageError(`There is no area "${area}" to set a ${field} for.`, {
        hint: `Create it with --area ${area}=<path>[,<path>...]`,
      });
    }
    await gitConfig(git, file, [`area.${area}.${field}`, value]);
  }
  if (edits.types.length > 0) {
    await gitConfig(git, file, ['--unset-all', 'commit.type'], { allowMissing: true });
    for (const type of edits.types) await gitConfig(git, file, ['--add', 'commit.type', type]);
  }
  for (const key of edits.unset) {
    await gitConfig(git, file, ['--unset-all', key], { allowMissing: true });
  }
  for (const { key, value } of edits.set) await gitConfig(git, file, [key, value]);
}

/**
 * Read a repository file and check it exactly as the workflow will load it.
 * @returns {Promise<{ parsed: object, config: object }>}
 */
async function validateFile(git, file, env, global) {
  const parsed = await ConfigFile.read(git, file, 'repository');
  const problems = [];
  for (const line of parsed.matches) {
    const match = parseMatch(line, env);
    if (match.error) problems.push(`repository.match ${match.error}`);
  }
  if (problems.length) {
    throw new WorkflowError(`Invalid match line(s): ${problems.join('; ')}`);
  }
  const config = validateConfig(mergeSettings(global?.settings ?? {}, parsed.settings), {
    source: 'repository configuration',
  });
  return { parsed, config };
}

/**
 * Copy `source` (or write `text`) to a hidden temporary file next to the target, apply the
 * edits, validate, and return the temporary file. The caller renames it into place.
 */
async function prepare({ git, env, target, text, source, edits, existingAreas }) {
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    if (source) copyFileSync(source, temp);
    else writeFileSync(temp, text, { mode: 0o600 });
    await applyEdits(git, temp, edits, existingAreas);
    const global = await new ConfigLoader({ env }).loadGlobal(git);
    const result = await validateFile(git, temp, env, global);
    return { temp, ...result, global };
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// --- locating a registration ----------------------------------------------------------

function isDirectory(file) {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Open the repository at `dir`; errors explain what is wrong with the path. */
async function openAt(dir, env) {
  if (!existsSync(dir)) {
    throw new WorkflowError(`Path does not exist: ${dir}`, {
      exitCode: ExitCode.USAGE,
      hint: 'Pass the directory of an existing Git repository.',
    });
  }
  if (!isDirectory(dir)) {
    throw new WorkflowError(`Not a directory: ${dir}`, {
      exitCode: ExitCode.USAGE,
      hint: 'Pass the directory of an existing Git repository.',
    });
  }
  try {
    return await Repository.open(new GitClient({ cwd: dir, env }));
  } catch (error) {
    if (error instanceof NotARepositoryError) {
      throw new WorkflowError(`Not a Git repository: ${dir}`, {
        exitCode: ExitCode.NOT_A_REPOSITORY,
        hint: 'Pass the directory of an existing Git repository (or create one with "git init").',
      });
    }
    throw error;
  }
}

/** Every registration file whose "path:" match equals `dir` (used when the directory is gone). */
async function filesMatchingPath(git, dir, env) {
  const found = [];
  for (const file of new RepositoryRegistry({ env }).files()) {
    let parsed;
    try {
      parsed = await ConfigFile.read(git, file, 'repository');
    } catch {
      continue;
    }
    for (const line of parsed.matches) {
      const match = parseMatch(line, env);
      if (match.kind === 'path' && match.value === dir) {
        found.push({ file, matchedBy: `path:${dir}` });
        break;
      }
    }
  }
  return found;
}

/**
 * Find the registration that `target` names: a repository directory (default: the
 * current directory), a registration name from "repo list", or the path of a
 * registered repository that no longer exists.
 *
 * @returns {Promise<{ file: string, matchedBy: string | null, repo: object | null }>}
 */
async function locate(target, { cwd, env }) {
  const git = new GitClient({ cwd: new WorkflowHome(env).root, env });
  const files = new RepositoryRegistry({ env }).files();
  if (target !== undefined && !target.includes('/') && target !== '.' && target !== '..') {
    const byName = files.find((file) => nameOf(file) === target.replace(/\.conf$/, ''));
    if (byName && !existsSync(path.resolve(cwd, target))) return { file: byName, matchedBy: null, repo: null };
  }

  const dir = path.resolve(cwd, target ?? '.');
  if (existsSync(dir)) {
    const repo = await openAt(dir, env);
    const match = await new RepositoryRegistry({ env }).find(repo);
    if (!match) throw notRegistered(mainDirectory(repo), env);
    return { file: match.file, matchedBy: match.matchedBy, repo };
  }

  const found = await filesMatchingPath(git, dir, env);
  if (found.length === 1) return { ...found[0], repo: null };
  if (found.length > 1) {
    throw new WorkflowError(`More than one registration names ${dir}.`, {
      hint: `Pass a registration name instead: ${found.map((entry) => nameOf(entry.file)).join(', ')}`,
    });
  }
  throw new WorkflowError(`No registered repository or registration named "${target}".`, {
    exitCode: ExitCode.USAGE,
    hint: 'Run "git-workflow repo list" to see the registered repositories.',
  });
}

/** The error shown when a repository has no registration. */
export function notRegistered(dir, env = process.env) {
  const moved = orphanedRegistrations(env)
    .map((entry) => `\n  → Moved from ${entry.paths[0]}? Keep its settings and staged changes: ${registerCommand(dir)} --from ${entry.name}`)
    .join('');
  return new WorkflowError(`This repository is not registered with git-workflow: ${dir}`, {
    exitCode: ExitCode.USAGE,
    hint: `Register it (the configuration is stored in ${new WorkflowHome(env).display(new WorkflowHome(env).repositoriesDir)}, never in the repository):\n    ${registerCommand(dir)}${moved}`,
  });
}

/**
 * Warn about area paths that match no file in the repository: a typo, a directory that
 * does not exist yet, or a case difference ("Front/" for front/) that Git's
 * case-sensitive pathspecs never match. Also warn about a glob pattern that is the exact
 * name of a file ("a[1].txt"): it would match other files too.
 */
async function warnAboutAreaPaths(repo, areas, logger) {
  if (!repo) return;
  const run = async (kind, args) =>
    (await repo.git.run(['ls-files', '-z', kind, ...(kind === '--others' ? ['--exclude-standard'] : []), ...args])).stdout.split('\0').filter(Boolean);
  // On a case-insensitive disk, "ls-files --others -- Front/" lists front/a.txt as an
  // untracked "Front/a.txt"; keep only untracked paths whose real spelling matches.
  const spelledAsOnDisk = (file) => {
    try {
      return realpathSync.native(path.join(repo.root, file)) === path.join(realpathSync.native(repo.root), file);
    } catch {
      return false;
    }
  };
  const list = async (args) => [...(await run('--cached', args)), ...(await run('--others', args)).filter(spelledAsOnDisk)];
  for (const area of areas) {
    for (const entry of area.paths) {
      if ((await list(['--', toPathspec(entry)])).length === 0) {
        const icase = await list(['--', toPathspec(entry).replace(/^:\(/, ':(icase,')]);
        const hint = icase.length ? ` It matches "${icase[0]}" only when letter case is ignored; Git matches area paths case-sensitively, so check the spelling.` : ' (Fine if it is created later.)';
        logger.warn(`Area "${area.name}": path "${entry}" matches no file in the repository.${hint}`);
      } else if (isGlobPath(entry) && !entry.startsWith('glob:') && (await list(['--', `:(top,literal)${plainPath(entry)}`])).length) {
        logger.warn(`Area "${area.name}": "${entry}" is the name of a file but is matched as a pattern (it contains * ? or [). Write "literal:${plainPath(entry)}" to match only that file.`);
      }
    }
  }
}

/**
 * The linked worktrees of a moved repository, as Git still records them: a worktree inside
 * the old directory moved along with it (`to` is its new place), one elsewhere stayed
 * where it was. Only worktrees that exist at their new place are returned.
 * @returns {Promise<{ oldRoot: string, from: string, to: string }[]>}
 */
async function linkedWorktrees(main, oldPaths, root) {
  const result = await main.git.run(['worktree', 'list', '--porcelain']);
  if (result.code !== 0) return [];
  const listed = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  const found = [];
  for (const from of listed.slice(1)) {
    for (const oldRoot of oldPaths) {
      const inside = from.startsWith(`${oldRoot}${path.sep}`);
      const to = inside ? path.join(root, path.relative(oldRoot, from)) : from;
      if (!existsSync(to)) continue;
      found.push({ oldRoot, from, to: realpathSync(to) });
    }
  }
  return found;
}

/**
 * "repo register --from <name>": the repository was moved or renamed. The old
 * registration (settings, areas) is pointed at the new directory, and staging areas
 * stored for the old directory are attached to the new one.
 */
async function relocate(context, repo, root, name, options) {
  const { env, ui, logger } = context;
  const file = new RepositoryRegistry({ env }).files().find((candidate) => nameOf(candidate) === name.replace(/\.conf$/, ''));
  if (!file) {
    throw new UsageError(`Unknown registration "${name}".`, { hint: 'See "git-workflow repo list".' });
  }
  const git = new GitClient({ cwd: new WorkflowHome(env).root, env });
  const parsed = await ConfigFile.read(git, file, 'repository');
  const oldPaths = parsed.matches.map((line) => parseMatch(line, env)).filter((match) => match.kind === 'path').map((match) => match.value);
  if (oldPaths.length === 0) {
    throw new WorkflowError(`"${name}" is not registered by directory (${parsed.matches.join(', ')}); there is nothing to move.`);
  }
  const alive = oldPaths.filter((dir) => existsSync(dir));
  if (alive.length) {
    throw new WorkflowError(`"${name}" still belongs to an existing directory: ${alive.join(', ')}. Nothing was changed.`, {
      hint: 'Use --from only for a repository that was moved or renamed. For a second repository, run "git-workflow repo register" without --from.',
    });
  }
  const accepted = options.yes
    ? true
    : await ui.confirmMoveRegistration({ name: nameOf(file), from: oldPaths.join(', '), to: root });
  if (!accepted) throw new UserCancelledError('Nothing was changed.');

  // Everything that can fail runs before the registration changes, so a failed run can be
  // repeated with --from (the old directory is still the registration's path).
  // Staging areas belong to a working tree: the old main working tree's areas go to the new
  // main working tree (also when this command runs in a linked worktree), and each linked
  // worktree's areas go to that worktree. `root` is the git directory itself for a
  // submodule or a --separate-git-dir repository; the repository at hand is used then.
  let main = repo;
  if (repo.root !== root) {
    try {
      main = await openAt(root, env);
    } catch {
      main = repo;
    }
  }
  // A "path:" match may name the .git directory; staging areas are keyed by the working tree.
  const oldRoots = [...new Set(oldPaths.map((dir) => (path.basename(dir) === '.git' ? path.dirname(dir) : dir)))];
  const worktrees = await linkedWorktrees(main, oldRoots, main.root);
  const adopted = [];
  const blocked = [];
  for (const dir of oldRoots) {
    const result = new StagingRelocation(main).adopt(dir, { worktrees: worktrees.filter((worktree) => worktree.oldRoot === dir) });
    adopted.push(...result.adopted);
    blocked.push(...result.blocked);
  }

  // Rewrite the registration on a copy, then replace it in one step.
  const temp = `${file}.${process.pid}.tmp`;
  copyFileSync(file, temp);
  try {
    for (const args of [
      ['--unset-all', 'repository.match', '^path:'],
      ['--add', 'repository.match', `path:${root}`],
    ]) {
      const result = await git.run(['config', '--file', temp, ...args]);
      if (result.code !== 0 && result.code !== 5) throw new WorkflowError(`Could not update ${file}: ${result.stderr.trim()}`);
    }
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  logger.success(`Moved registration ${name}: ${oldPaths.join(', ')} → ${root}`);
  if (adopted.length) logger.info(`Staged changes kept for: ${adopted.join(', ')} (see "git-workflow staged").`);
  for (const reason of blocked) logger.warn(`Staged changes of the old location were not attached: ${reason}.`);
  if (worktrees.length) {
    const moved = worktrees.filter((worktree) => worktree.from !== worktree.to).map((worktree) => shellQuote(worktree.to));
    logger.hint(
      `Linked worktrees still point to the old location. Repair them with Git: command git -C ${shellQuote(root)} worktree repair${moved.length ? ` ${moved.join(' ')}` : ''}`,
    );
  }
  logger.hint('The repository itself was not changed.');
  return ExitCode.OK;
}

// --- subcommands ----------------------------------------------------------------------

async function register(context, target, options) {
  const { cwd, env, ui, logger } = context;
  const dir = path.resolve(cwd, target ?? '.');
  const repo = await openAt(dir, env);
  const root = mainDirectory(repo);
  const home = new WorkflowHome(env).root;

  if (home === root || home.startsWith(`${root}${path.sep}`)) {
    throw new WorkflowError(
      `The git-workflow directory ${home} is inside this repository; registering it would write into the repository.`,
      { hint: 'Set GIT_WORKFLOW_HOME to a directory outside the repository.' },
    );
  }

  const existing = await new RepositoryRegistry({ env }).find(repo);
  if (existing?.matchedBy.startsWith('path:')) {
    throw new WorkflowError(
      `This repository is already registered: ${new WorkflowHome(env).display(existing.file)} (${existing.matchedBy}). Nothing was changed.`,
      {
        hint: `View it with "git-workflow repo show ${nameOf(existing.file)}", change it with "git-workflow repo update ${nameOf(existing.file)} ...".`,
      },
    );
  }

  if (options.from) {
    const ignored = [
      ['--area', options.areas?.length],
      ['--scope', options.scopes?.length],
      ['--description', options.descriptions?.length],
      ['--type', options.types?.length],
      ['--set', options.set?.length],
      ['--unset', options.unset?.length],
      ['--no-detect', options.noDetect],
    ].filter(([, used]) => used).map(([flag]) => flag);
    if (ignored.length) {
      throw new UsageError(`--from keeps the old registration's settings; it cannot be combined with ${ignored.join(', ')}.`, {
        hint: 'Move the registration first, then change it with "git-workflow repo update".',
      });
    }
    return relocate(context, repo, root, options.from, options);
  }
  if (repo.root !== root) logger.info(`${repo.root} is a linked worktree; registering its main working tree.`);
  logger.info(`Git root: ${root}`);
  if (existing) {
    logger.warn(
      `${new WorkflowHome(env).display(existing.file)} currently applies through ${existing.matchedBy}; the new path registration will take precedence for this repository.`,
    );
  }

  const edits = parseEdits(options);
  const areas = edits.areas.size > 0 || options.noDetect ? {} : new LayoutDetector().detect(repo.root).areas;
  const text = formatRepositoryConfig({
    matches: [`path:${root}`],
    settings: { areas },
    comment:
      'git-workflow repository registration (created by "git-workflow repo register").\n' +
      'Commit types and preferences default to ~/.git-workflow/config/global/config;\n' +
      'change this file with "git-workflow repo update" or "git config --file <this file>".',
  });

  let file = path.join(new WorkflowHome(env).repositoriesDir, repositoryFileName(repo));
  for (let n = 2; existsSync(file); n += 1) {
    file = path.join(new WorkflowHome(env).repositoriesDir, repositoryFileName(repo).replace(/\.conf$/, `-${n}.conf`));
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const prepared = await prepare({ git: repo.git, env, target: file, text, edits, existingAreas: Object.keys(areas) });

  const finalText = readFileSync(prepared.temp, 'utf8');
  ui.showConfigProposal({
    config: { areas: prepared.parsed.settings.areas ?? {} },
    file: new WorkflowHome(env).display(file),
    text: finalText,
    heading: edits.areas.size > 0 ? 'Project areas:' : undefined,
  });
  if (!prepared.parsed.hasAreas) {
    logger.warn('No project areas are configured; areas will be detected from the layout. Add some with "git-workflow repo update --area NAME=PATH".');
  }
  const accepted = options.yes ? true : await ui.confirmWriteConfig();
  if (!accepted) {
    rmSync(prepared.temp, { force: true });
    throw new UserCancelledError('Nothing was written.');
  }
  try {
    ConfigLoader.write({ file, text: finalText });
  } finally {
    rmSync(prepared.temp, { force: true });
  }
  logger.success(`Registered ${root}`);
  await warnAboutAreaPaths(repo, prepared.config?.areas ?? [], logger);
  logger.log(`  Registration: ${nameOf(file)}`);
  logger.log(`  File:         ${new WorkflowHome(env).display(file)}`);
  logger.hint('The repository itself was not changed. "git add ." / "git commit" / "git push" now use this configuration.');
  return ExitCode.OK;
}

async function list({ cwd, env, logger }, options) {
  const git = new GitClient({ cwd: new WorkflowHome(env).root, env });
  let current = null;
  try {
    const repo = await Repository.open(new GitClient({ cwd, env }));
    current = (await new RepositoryRegistry({ env }).find(repo))?.file ?? null;
  } catch {
    current = null;
  }

  const entries = [];
  for (const file of new RepositoryRegistry({ env }).files()) {
    const entry = { name: nameOf(file), file, current: file === current };
    try {
      const parsed = await ConfigFile.read(git, file, 'repository');
      const matches = parsed.matches.map((line) => parseMatch(line, env));
      entry.matches = parsed.matches;
      entry.paths = matches.filter((match) => match.kind === 'path').map((match) => match.value);
      entry.exists = entry.paths.length === 0 ? null : entry.paths.some((dir) => existsSync(dir));
      entry.areas = Object.keys(parsed.settings.areas ?? {});
      entry.mode = parsed.mode ?? null;
    } catch (error) {
      entry.error = error.message;
    }
    entries.push(entry);
  }

  if (options.json) {
    logger.log(JSON.stringify(entries, null, 2));
    return ExitCode.OK;
  }
  if (entries.length === 0) {
    logger.info('No repositories are registered.');
    logger.hint('Register one with: git-workflow repo register <path>');
    return ExitCode.OK;
  }
  logger.log(`Registered repositories (${entries.length}) in ${new WorkflowHome(env).display(new WorkflowHome(env).repositoriesDir)}:`);
  logger.log('');
  const width = Math.max(4, ...entries.map((entry) => entry.name.length));
  for (const entry of entries) {
    const marker = entry.current ? '*' : ' ';
    if (entry.error) {
      logger.log(`${marker} ${entry.name.padEnd(width)}  INVALID: ${entry.error}`);
      continue;
    }
    const where = entry.paths.length
      ? entry.paths.map((dir) => new WorkflowHome(env).display(dir)).join(', ')
      : entry.matches.join(', ');
    const status = entry.exists === false ? '  (directory not found)' : '';
    const areas = entry.areas.length ? `${entry.areas.length} area(s)` : 'areas detected';
    const mode = entry.mode ? `, mode ${entry.mode}` : '';
    logger.log(`${marker} ${entry.name.padEnd(width)}  ${where}  [${areas}${mode}]${status}`);
  }
  if (current) {
    logger.log('');
    logger.log('* the repository of the current directory');
  }
  return ExitCode.OK;
}

async function show(context, target, options) {
  const { cwd, env, logger } = context;
  const located = await locate(target, { cwd, env });
  if (!options.json) {
    logger.log(`Registration:   ${nameOf(located.file)}`);
    if (located.repo) logger.log(`Repository:     ${mainDirectory(located.repo)}`);
  }
  if (located.repo) {
    const loaded = await new ConfigLoader({ env }).load(located.repo);
    return runConfig(
      {
        config: loaded.config,
        configSource: loaded.source,
        configFile: loaded.file,
        globalFile: loaded.globalFile,
        matchedBy: loaded.matchedBy,
        mode: loaded.mode,
        logger,
      },
      options,
    );
  }
  // The repository is not available (moved or deleted): show the stored settings.
  const git = new GitClient({ cwd: new WorkflowHome(env).root, env });
  const global = await new ConfigLoader({ env }).loadGlobal(git);
  const { parsed, config } = await validateFile(git, located.file, env, global);
  if (!options.json) logger.warn(`The repository is not available (${parsed.matches.join(', ')}).`);
  return runConfig(
    {
      config,
      configSource: parsed.hasAreas ? 'file' : 'detected',
      configFile: located.file,
      globalFile: global?.file ?? null,
      matchedBy: located.matchedBy ?? parsed.matches.join(', '),
      mode: modeFromEnv(env) ?? parsed.mode ?? global?.mode ?? 'configured',
      logger,
    },
    options,
  );
}

async function update(context, target, options) {
  const { cwd, env, logger } = context;
  const edits = parseEdits(options);
  if (!hasEdits(edits)) {
    throw new UsageError('Nothing to update.', {
      hint: 'Use --area NAME=PATH[,PATH], --scope NAME=SCOPE, --description NAME=TEXT, --remove-area NAME, --type TYPE, --set KEY=VALUE or --unset KEY.',
    });
  }
  const located = await locate(target, { cwd, env });
  const git = located.repo?.git ?? new GitClient({ cwd: new WorkflowHome(env).root, env });
  const current = await ConfigFile.read(git, located.file, 'repository');
  const before = readFileSync(located.file, 'utf8');
  const prepared = await prepare({
    git,
    env,
    target: located.file,
    source: located.file,
    edits,
    existingAreas: Object.keys(current.settings.areas ?? {}),
  });
  const after = readFileSync(prepared.temp, 'utf8');
  if (after === before) {
    rmSync(prepared.temp, { force: true });
    logger.info(`No changes: ${new WorkflowHome(env).display(located.file)} already has these settings.`);
    return ExitCode.OK;
  }
  renameSync(prepared.temp, located.file);
  logger.success(`Updated ${new WorkflowHome(env).display(located.file)}`);
  const areas = prepared.config.areas;
  if (prepared.parsed.hasAreas) {
    const width = Math.max(4, ...areas.map((area) => area.name.length));
    for (const area of areas) {
      logger.log(`  ${area.name.padEnd(width)}  scope: ${area.scope.padEnd(width)}  paths: ${area.paths.join(', ')}`);
    }
  } else {
    logger.log('  (no areas configured; they are detected from the layout)');
  }
  await warnAboutAreaPaths(located.repo, prepared.parsed.hasAreas ? areas : [], logger);
  logger.hint(`The repository itself was not changed. Full view: git-workflow repo show ${nameOf(located.file)}`);
  return ExitCode.OK;
}

async function unregister(context, target, options) {
  const { cwd, env, ui, logger } = context;
  const located = await locate(target, { cwd, env });
  const git = located.repo?.git ?? new GitClient({ cwd: new WorkflowHome(env).root, env });
  let matches = [];
  try {
    matches = (await ConfigFile.read(git, located.file, 'repository')).matches;
  } catch {
    matches = ['(file could not be read)'];
  }
  logger.log(`Registration:   ${nameOf(located.file)}`);
  logger.log(`File:           ${new WorkflowHome(env).display(located.file)}`);
  logger.log(`Matches:        ${matches.join(', ')}`);
  if (located.matchedBy && !located.matchedBy.startsWith('path:')) {
    logger.warn(`This file applies through ${located.matchedBy}, so it may also apply to other clones.`);
  }
  const accepted = options.yes ? true : await ui.confirmUnregister({ name: nameOf(located.file) });
  if (!accepted) throw new UserCancelledError('Nothing was removed.');
  rmSync(located.file);
  logger.success(`Unregistered ${nameOf(located.file)}; removed ${new WorkflowHome(env).display(located.file)}.`);
  logger.hint('Only the git-workflow configuration was removed; the repository and its Git files were not changed.');
  return ExitCode.OK;
}

/**
 * @typedef {object} RepoOptions
 * @property {string} [subcommand]
 * @property {string} [target]
 * @property {string[]} [areas]
 * @property {string[]} [scopes]
 * @property {string[]} [descriptions]
 * @property {string[]} [removeAreas]
 * @property {string[]} [types]
 * @property {string[]} [set]
 * @property {string[]} [unset]
 * @property {boolean} [noDetect]
 * @property {boolean} [yes]
 * @property {boolean} [json]
 *
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, ui: object, logger: object }} context
 * @param {RepoOptions} options
 */
export async function runRepo(context, options = {}) {
  const { subcommand, target } = options;
  switch (subcommand) {
    case 'register':
      return register(context, target, options);
    case 'list':
      return list(context, options);
    case 'show':
      return show(context, target, options);
    case 'update':
      return update(context, target, options);
    case 'unregister':
      return unregister(context, target, options);
    default:
      throw new UsageError(
        subcommand ? `Unknown repo command "${subcommand}".` : 'Missing repo command.',
        { hint: `Use one of: ${REPO_SUBCOMMANDS.map((name) => `git-workflow repo ${name}`).join(', ')}` },
      );
  }
}
