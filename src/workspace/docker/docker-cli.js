import { displayCommand } from '../core/command-line.js';
import { dockerError } from '../core/errors.js';
import { execute } from '../core/exec.js';
import { findExecutable } from '../core/executables.js';
import { dockerFailure } from './docker-errors.js';

const FALLBACKS = ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker', '/Applications/Docker.app/Contents/Resources/bin/docker'];

export class DockerCli {
  #settings;
  #env;

  constructor({ settings, env }) {
    this.#settings = settings;
    this.#env = env;
  }

  get env() {
    const { context } = this.#settings.get('docker');
    if (!context) return this.#env;
    const { DOCKER_HOST, ...rest } = this.#env;
    return { ...rest, DOCKER_CONTEXT: context };
  }

  get executable() {
    const { executable } = this.#settings.get('docker');
    for (const name of executable ? [executable] : ['docker', ...FALLBACKS]) {
      const found = findExecutable(name, { env: this.#env });
      if (found.path) return found.path;
      if (found.denied) throw dockerError('permission-denied', `${found.denied} is not executable.`);
    }
    throw dockerError('cli-missing', executable ? `Docker was not found at ${executable}.` : 'The Docker command-line tool was not found.', { recovery: ['Install Docker, or set the path of its executable in Settings → Docker.'] });
  }

  command(args) {
    return { executable: this.executable, args, env: this.env };
  }

  compose(args) {
    const { composeExecutable } = this.#settings.get('docker');
    if (!composeExecutable) return this.command(['compose', ...args]);
    const found = findExecutable(composeExecutable, { env: this.#env });
    if (!found.path) throw dockerError('compose-missing', `Docker Compose was not found at ${composeExecutable}.`, { recovery: ['Correct its path in Settings → Docker.'] });
    return { executable: found.path, args, env: this.env };
  }

  async run(args, { timeout = this.#settings.get('docker').commandTimeout, component = null, fallback, tolerate = false, compose = false, cwd } = {}) {
    const command = compose ? this.compose(args) : this.command(args);
    const result = await execute(command.executable, command.args, { env: command.env, timeout, cwd });
    const label = displayCommand('docker', compose ? ['compose', ...args] : args);
    if (result.stopped === 'timeout') throw dockerError('docker-timeout', 'Docker did not answer in time.', { component, command: label, recovery: ['Check that Docker is responsive, then try again.'] });
    if (result.code !== 0 && !tolerate) throw dockerFailure(result.stderr || result.stdout, { component, command: label, fallback });
    return result;
  }
}
