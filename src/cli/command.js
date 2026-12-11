export const Needs = Object.freeze({
  NOTHING: 'nothing',
  REGISTRY: 'registry',
  REPOSITORY: 'repository',
  CONFIGURATION: 'configuration',
});

export class Command {
  static id = '';

  static needs = Needs.CONFIGURATION;

  static workflow = false;

  static changesRepository = false;

  static requiresRegistration = false;

  get id() {
    return this.constructor.id;
  }

  get spec() {
    const { needs, workflow, changesRepository, requiresRegistration } = this.constructor;
    return { needs, workflow, changesRepository, requiresRegistration };
  }

  async run(context, options = {}) {
    throw new Error(`${this.constructor.name} does not implement run()`);
  }
}

export class CommandRegistry {
  #commands = new Map();

  register(...commands) {
    for (const command of commands) {
      if (this.#commands.has(command.id)) throw new Error(`Command "${command.id}" is registered twice.`);
      this.#commands.set(command.id, command);
    }
    return this;
  }

  get(id) {
    return this.#commands.get(id);
  }

  get ids() {
    return [...this.#commands.keys()];
  }
}
