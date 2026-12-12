export const Needs = Object.freeze({
  REGISTRY: 'registry',
  REPOSITORY: 'repository',
  CONFIGURATION: 'configuration',
});

export class Action {
  static id = '';

  static needs = Needs.CONFIGURATION;

  static workflow = false;

  static requiresRegistration = false;

  get id() {
    return this.constructor.id;
  }

  get spec() {
    const { needs, workflow, requiresRegistration } = this.constructor;
    return { needs, workflow, requiresRegistration };
  }

  async run(context, options = {}) {
    throw new Error(`${this.constructor.name} does not implement run()`);
  }
}

export class ActionRegistry {
  #actions = new Map();

  register(...actions) {
    for (const action of actions) {
      if (this.#actions.has(action.id)) throw new Error(`Action "${action.id}" is registered twice.`);
      this.#actions.set(action.id, action);
    }
    return this;
  }

  get(id) {
    return this.#actions.get(id);
  }

  get ids() {
    return [...this.#actions.keys()];
  }
}
