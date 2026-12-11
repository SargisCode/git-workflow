import { Application } from './cli/application.js';

export function main(argv, io = {}) {
  return new Application(io).run(argv);
}
