import os from 'node:os';
import path from 'node:path';

/**
 * Everything git-workflow owns lives in one directory outside every repository:
 *
 *   ~/.git-workflow/
 *     config/global/config          defaults for every repository
 *     config/repositories/*.conf    one file per repository (matched by identity)
 *     state/<id>.json               the "git add ." selection, one file per worktree
 *
 * GIT_WORKFLOW_HOME moves the whole directory (the shell integration exports it).
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function workflowHome(env = process.env) {
  if (env.GIT_WORKFLOW_HOME) return path.resolve(env.GIT_WORKFLOW_HOME);
  return path.join(env.HOME || os.homedir(), '.git-workflow');
}

export const globalConfigFile = (env) => path.join(workflowHome(env), 'config', 'global', 'config');
export const repositoriesDir = (env) => path.join(workflowHome(env), 'config', 'repositories');
export const stateDir = (env) => path.join(workflowHome(env), 'state');

/** Show a path with the home directory abbreviated to "~". */
export function displayPath(file, env = process.env) {
  const home = env.HOME || os.homedir();
  return home && (file === home || file.startsWith(`${home}${path.sep}`))
    ? `~${file.slice(home.length)}`
    : file;
}
