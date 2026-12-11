import { Command, Needs } from '../cli/command.js';
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { mainDirectory, registerCommand } from '../config/repositories.js';
import { findAllOnPath, GitClient, resolveGitBinary } from '../git/git-client.js';
import { MIN_GIT_VERSION, parseGitVersion, Repository, versionAtLeast } from '../git/repository.js';
import { ExitCode } from '../utils/errors.js';
import { WorkflowServices } from '../config/services.js';

export const MIN_NODE_MAJOR = 26;
const MARKER_BEGIN = '# >>> git-workflow >>>';
const MARKER_END = '# <<< git-workflow <<<';
const HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-push'];
const MODES = ['on', 'always', 'configured', 'off', 'OFF', '0', 'false', 'disabled'];

/** Startup files that may contain the integration, as [label, absolute path]. */
export function startupFiles(env) {
  const home = env.HOME ?? '';
  return [
    ['~/.zshrc', path.join(env.ZDOTDIR || home, '.zshrc')],
    ['~/.bashrc', path.join(home, '.bashrc')],
    ['~/.bash_profile', path.join(home, '.bash_profile')],
  ];
}

/**
 * Inspect a startup file: is the integration block there, and does anything else define
 * `git` (an alias wins over our function; a later function replaces it)?
 * @param {string} text
 */
export function inspectStartupFile(text) {
  const installed = text.includes(MARKER_BEGIN);
  const outside = text.replace(new RegExp(`${MARKER_BEGIN}[\\s\\S]*?${MARKER_END}`, 'g'), '');
  return {
    installed,
    alias: /^[ \t]*alias[ \t]+git=/m.test(outside),
    func: /^[ \t]*(function[ \t]+git([ \t]|\(|\{|$)|git[ \t]*\([ \t]*\))/m.test(outside),
  };
}

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Collect every check. Never changes anything. */
export async function collectDiagnostics({ cwd, env }) {
  const { home: workflowHome, loader } = new WorkflowServices(env);
  const checks = [];
  const add = (status, label, detail, hint) => checks.push({ status, label, detail, hint });

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add(
    nodeMajor >= MIN_NODE_MAJOR ? 'ok' : 'fail',
    'Node.js',
    `${process.versions.node} (${process.execPath})`,
    nodeMajor >= MIN_NODE_MAJOR
      ? undefined
      : `Install Node.js ${MIN_NODE_MAJOR} or newer (e.g. "nvm install ${MIN_NODE_MAJOR}").`,
  );

  const home = workflowHome.root;
  add(
    existsSync(path.join(home, 'bin', 'git-workflow.js')) ? 'ok' : 'warn',
    'Installation',
    workflowHome.display(home),
    existsSync(path.join(home, 'bin', 'git-workflow.js'))
      ? undefined
      : 'Not installed there; run install.sh from the git-workflow sources.',
  );

  // Git executable resolution.
  const binary = resolveGitBinary(env);
  const onPath = findAllOnPath('git', env);
  if (!binary) {
    add('fail', 'Git executable', 'not found on PATH', 'Install Git and make sure it is on PATH.');
    return checks;
  }
  let real = binary;
  try {
    real = realpathSync(binary);
  } catch {
    // keep as is
  }
  let wrapper = false;
  try {
    const head = readFileSync(real).subarray(0, 8192).toString('latin1');
    wrapper = head.startsWith('#!') && /git-workflow/.test(head);
  } catch {
    // unreadable binary: nothing to inspect
  }
  add(
    wrapper ? 'fail' : 'ok',
    'Git executable',
    `${binary}${real !== binary ? ` → ${real}` : ''}${env.GIT_WORKFLOW_GIT_BINARY ? ' (GIT_WORKFLOW_GIT_BINARY)' : ''}${onPath.length > 1 ? `; also on PATH: ${onPath.slice(1).join(', ')}` : ''}`,
    wrapper
      ? 'This "git" is a script that calls git-workflow, which would recurse. Remove it from PATH or set GIT_WORKFLOW_GIT_BINARY to the real Git.'
      : undefined,
  );

  const git = new GitClient({ cwd, env, binary });
  const version = parseGitVersion((await git.run(['--version'])).stdout);
  const versionOk = Boolean(version) && versionAtLeast(version, MIN_GIT_VERSION);
  add(
    versionOk ? 'ok' : 'fail',
    'Git version',
    version ? version.join('.') : 'unknown',
    versionOk ? undefined : `Git ${MIN_GIT_VERSION.join('.')} or newer is required.`,
  );

  // Exported Git location variables silently redirect every git command (and the
  // component staging areas) to another index or repository.
  // Git's own list of variables that locate the repository, its index and objects
  // (GIT_DIR, GIT_COMMON_DIR, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY, GIT_WORK_TREE, ...).
  // Config overrides and the prefix are not about location; GIT_NAMESPACE is, but is not listed.
  const listed = await git.run(['rev-parse', '--local-env-vars']);
  const known = listed.code === 0 ? listed.stdout.split('\n').filter(Boolean) : ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_WORK_TREE'];
  const NOT_LOCATION = new Set(['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_PREFIX']);
  const redirected = [...new Set([...known, 'GIT_NAMESPACE'])]
    .filter((name) => !NOT_LOCATION.has(name))
    .filter((name) => env[name]);
  add(
    redirected.length ? 'warn' : 'ok',
    'Git environment',
    redirected.length ? redirected.map((name) => `${name}=${env[name]}`).join(', ') : 'no GIT_DIR / GIT_COMMON_DIR / GIT_INDEX_FILE overrides',
    redirected.length ? `Unset ${redirected.join(', ')} in your shell unless you set them on purpose: every git command uses them.` : undefined,
  );

  try {
    const global = await loader.loadGlobal(git);
    add(
      global ? 'ok' : 'warn',
      'Global config',
      global ? workflowHome.display(global.file) : `${workflowHome.display(workflowHome.globalConfigFile)} not found`,
      global ? undefined : 'Built-in defaults are used; install.sh creates this file.',
    );
  } catch (error) {
    add('fail', 'Global config', `${error.message}\n      - ${error.problems.join('\n      - ')}`, error.hint);
  }

  // Shell integration and conflicts.
  const files = startupFiles(env).filter(([, file]) => existsSync(file));
  const inspected = files.map(([label, file]) => [
    label,
    inspectStartupFile(readFileSync(file, 'utf8')),
  ]);
  const installedIn = inspected.filter(([, info]) => info.installed).map(([label]) => label);
  if (env.GIT_WORKFLOW_SHELL) {
    add(
      'ok',
      'Shell integration',
      `active in this ${env.GIT_WORKFLOW_SHELL} session${installedIn.length ? ` (installed in ${installedIn.join(', ')})` : ''}`,
    );
  } else if (installedIn.length > 0) {
    add(
      'warn',
      'Shell integration',
      `installed in ${installedIn.join(', ')}, but this process was not started through it`,
      'Run "git-workflow doctor" from a new terminal, or source the startup file.',
    );
  } else {
    add(
      'warn',
      'Shell integration',
      'not installed',
      'Run ~/.git-workflow/install.sh (or see the README for manual setup).',
    );
  }
  for (const [label, info] of inspected) {
    if (info.alias)
      add(
        'fail',
        'Command conflict',
        `${label} defines "alias git=..."`,
        'Aliases take precedence over the git function; remove the alias.',
      );
    if (info.func)
      add(
        'warn',
        'Command conflict',
        `${label} defines another "git" function`,
        'Whichever definition comes last wins; keep only one.',
      );
  }
  const mode = env.GIT_WORKFLOW_MODE;
  if (mode && !MODES.includes(mode)) {
    add('warn', 'GIT_WORKFLOW_MODE', `unknown value "${mode}"`, 'Use on, configured or off.');
  } else if (mode && ['off', 'OFF', '0', 'false', 'disabled'].includes(mode)) {
    add('warn', 'GIT_WORKFLOW_MODE', 'off: the git function passes everything to native Git');
  }

  // Repository-specific checks.
  let repo;
  try {
    repo = await Repository.open(git);
  } catch (error) {
    add(
      'warn',
      'Repository',
      error.message,
      'Run doctor inside a repository for repository checks.',
    );
    return checks;
  }
  add('ok', 'Repository', repo.root);

  try {
    const loaded = await loader.load(repo);
    if (loaded.file) {
      add(
        'ok',
        'Configuration',
        `${workflowHome.display(loaded.file)} (${loaded.matchedBy}): ${loaded.config.areas.length} area(s), ${loaded.config.commit.types.length} commit type(s)`,
      );
    } else {
      add(
        'warn',
        'Configuration',
        'this repository is not registered; areas are detected from the layout',
        `Register it (stored outside the repository): ${registerCommand(mainDirectory(repo))}`,
      );
    }
    for (const warning of loaded.config.warnings ?? []) add('warn', 'Configuration', warning);
    add(
      loaded.mode === 'on' || (loaded.mode === 'configured' && loaded.configured) ? 'ok' : 'warn',
      'Mode',
      `${loaded.mode}${
        loaded.mode === 'off' || (loaded.mode === 'configured' && !loaded.configured)
          ? ': "git add ." / "git commit" / "git push" run native Git here'
          : ''
      }`,
    );
  } catch (error) {
    add(
      'fail',
      'Configuration',
      `${error.message}${error.problems?.length ? `\n      - ${error.problems.join('\n      - ')}` : ''}`,
      error.hint,
    );
  }

  for (const name of ['add', 'commit', 'push']) {
    if (await repo.configValue(`alias.${name}`)) {
      add(
        'warn',
        'Git alias',
        `alias.${name} is set but Git ignores aliases for built-in commands`,
        `Remove it: git config --unset alias.${name}`,
      );
    }
  }

  const hooksDir = path.resolve(
    repo.root,
    (await git.at(repo.root).output(['rev-parse', '--git-path', 'hooks'])) || '.git/hooks',
  );
  const present = existsSync(hooksDir)
    ? HOOKS.filter((name) => existsSync(path.join(hooksDir, name)))
    : [];
  const active = present.filter((name) => isExecutable(path.join(hooksDir, name)));
  const inactive = present.filter((name) => !active.includes(name));
  const hooksPath = await repo.configValue('core.hooksPath');
  add(
    'ok',
    'Git hooks',
    `${hooksPath ? `core.hooksPath=${hooksPath}` : 'core.hooksPath unset'}; git-workflow installs no hooks`,
  );
  if (active.length === 0) {
    add('ok', 'Git hooks', `no active ${HOOKS.join(', ')} hooks in ${hooksDir}`);
  } else {
    add('ok', 'Git hooks', `${active.join(', ')} in ${hooksDir} run normally (never bypassed)`);
  }
  if (inactive.length > 0) {
    add(
      'warn',
      'Git hooks',
      `not executable, so Git ignores them: ${inactive.join(', ')}`,
      `chmod +x ${inactive.map((name) => `'${path.join(hooksDir, name)}'`).join(' ')}`,
    );
  }

  if ((await repo.configValue('commit.gpgsign'))?.toLowerCase() === 'true') {
    const format = (await repo.configValue('gpg.format')) ?? 'openpgp';
    const program =
      (await repo.configValue(`gpg.${format}.program`)) ??
      (format === 'openpgp' ? await repo.configValue('gpg.program') : null) ??
      { openpgp: 'gpg', ssh: 'ssh-keygen', x509: 'gpgsm' }[format] ??
      'gpg';
    const found = path.isAbsolute(program)
      ? isExecutable(program)
      : findAllOnPath(program, env).length > 0;
    add(
      found ? 'ok' : 'fail',
      'Commit signing',
      `commit.gpgsign=true (${format}, ${program})`,
      found ? undefined : `"${program}" was not found; commits will fail to sign.`,
    );
  }

  const identity = await repo.commits.identityProblem();
  add(
    identity ? 'fail' : 'ok',
    'Commit identity',
    identity ?? 'user.name and user.email are set',
    identity
      ? 'git config user.name "Your Name" && git config user.email you@example.com'
      : undefined,
  );

  return checks;
}

export class DoctorCommand extends Command {
  static id = 'doctor';
  static needs = Needs.NOTHING;

  /**
   * git-workflow doctor. Exit code 1 when any check fails.
   * @param {{ cwd: string, env: NodeJS.ProcessEnv, logger: ReturnType<import('../utils/logger.js').createLogger> }} io
   */
  async run({ cwd, env, logger }) {
    const checks = await collectDiagnostics({ cwd, env });
    const icon = { ok: '✔', warn: '⚠', fail: '✖' };
    const width = Math.max(...checks.map((check) => check.label.length));
    for (const check of checks) {
      const color = { ok: 'green', warn: 'yellow', fail: 'red' }[check.status];
      logger.log(
        `${logger.style(color, icon[check.status])} ${check.label.padEnd(width)}  ${check.detail}`,
      );
      if (check.hint) logger.log(`  ${' '.repeat(width)}  ${logger.style('dim', `→ ${check.hint}`)}`);
    }
    const failed = checks.filter((check) => check.status === 'fail').length;
    const warned = checks.filter((check) => check.status === 'warn').length;
    logger.log('');
    logger.log(
      failed
        ? `${failed} problem(s), ${warned} warning(s).`
        : `No problems found${warned ? ` (${warned} warning(s))` : ''}.`,
    );
    return failed ? ExitCode.ERROR : ExitCode.OK;
  }
}
