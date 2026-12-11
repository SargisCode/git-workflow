import { Application } from './cli/application.js';

/**
 * Run the CLI and return the exit code. Never calls process.exit itself.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {import('./cli/application.js').ApplicationIo} [io]
 */
export function main(argv, io = {}) {
  return new Application(io).run(argv);
}
