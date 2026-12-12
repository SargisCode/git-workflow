import { GitClient } from '../git/git-client.js';
import { WorkflowHome } from './home.js';
import { ConfigLoader } from './loader.js';
import { RepositoryRegistry } from './repositories.js';

export class WorkflowServices {
  #env;
  #home;
  #registry;
  #loader;

  constructor(env = process.env) {
    this.#env = env;
  }

  get env() {
    return this.#env;
  }

  get home() {
    return (this.#home ??= new WorkflowHome(this.#env));
  }

  get registry() {
    return (this.#registry ??= new RepositoryRegistry({ env: this.#env }));
  }

  get loader() {
    return (this.#loader ??= new ConfigLoader({ env: this.#env, registry: this.registry }));
  }

  homeGit() {
    return new GitClient({ cwd: this.home.root, env: this.#env });
  }
}
