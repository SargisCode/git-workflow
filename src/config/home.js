import os from 'node:os';
import path from 'node:path';

export class WorkflowHome {
  #env;

  constructor(env = process.env) {
    this.#env = env;
  }

  get root() {
    if (this.#env.GIT_WORKFLOW_HOME) return path.resolve(this.#env.GIT_WORKFLOW_HOME);
    return path.join(this.#userHome, '.git-workflow');
  }

  get globalConfigFile() {
    return path.join(this.root, 'config', 'global', 'config');
  }

  get repositoriesDir() {
    return path.join(this.root, 'config', 'repositories');
  }

  get groupsFile() {
    return path.join(this.root, 'config', 'groups.json');
  }

  get stateDir() {
    return path.join(this.root, 'state');
  }

  display(file) {
    const home = this.#userHome;
    return home && (file === home || file.startsWith(`${home}${path.sep}`)) ? `~${file.slice(home.length)}` : file;
  }

  get #userHome() {
    return this.#env.HOME || os.homedir();
  }
}
