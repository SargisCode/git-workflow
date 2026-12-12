import { Registrations } from './registrations.js';

export class RepoSubcommand {
  static id = '';

  constructor(context) {
    this.context = context;
    this.services = context.services;
    this.home = context.services.home;
    this.logger = context.logger;
    this.registrations = new Registrations(context.services);
  }

  async run(target, options) {
    throw new Error(`${this.constructor.name} does not implement run()`);
  }

  display(file) {
    return this.home.display(file);
  }
}

export const nameOf = Registrations.nameOf;
