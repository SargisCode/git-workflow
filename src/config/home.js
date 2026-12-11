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
 */
export class WorkflowHome {
  #env;

  /** @param {NodeJS.ProcessEnv} [env] */
  constructor(env = process.env) {
    this.#env = env;
  }

  /** The installation, configuration and state directory. */
  get root() {
    if (this.#env.GIT_WORKFLOW_HOME) return path.resolve(this.#env.GIT_WORKFLOW_HOME);
    return path.join(this.#userHome, '.git-workflow');
  }

  /** Defaults for every repository. */
  get globalConfigFile() {
    return path.join(this.root, 'config', 'global', 'config');
  }

  /** One configuration file per registered repository. */
  get repositoriesDir() {
    return path.join(this.root, 'config', 'repositories');
  }

  /** Saved selections and isolated staging areas. */
  get stateDir() {
    return path.join(this.root, 'state');
  }

  /** Show a path with the user's home directory abbreviated to "~". */
  display(file) {
    const home = this.#userHome;
    return home && (file === home || file.startsWith(`${home}${path.sep}`)) ? `~${file.slice(home.length)}` : file;
  }

  get #userHome() {
    return this.#env.HOME || os.homedir();
  }
}
