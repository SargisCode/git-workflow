import { t, validate } from '../core/schema.js';
import { validationError, WorkspaceError } from '../core/errors.js';
import { Confirmations } from './confirmations.js';

export class OperationRouter {
  #operations;
  #confirmations = new Confirmations();

  constructor({ operations }) {
    this.#operations = operations;
  }

  get ids() {
    return Object.keys(this.#operations);
  }

  isGuarded(id) {
    return Boolean(this.#operation(id).describe);
  }

  async prepare(id, args) {
    const operation = this.#operation(id);
    if (!operation.describe) throw validationError(`“${id}” needs no confirmation.`);
    const request = validate(operation.request, args ?? {});
    const description = await operation.describe(request);
    return { ...description, token: this.#confirmations.issue(id, request) };
  }

  async invoke(id, args, token = null) {
    const operation = this.#operation(id);
    const request = validate(operation.request, args ?? {});
    if (operation.describe) this.#confirmations.redeem(id, request, validate(t.string({ max: 200 }), token ?? '', 'The confirmation'));
    const value = await operation.handler(request);
    try {
      return operation.response.check(value, 'response');
    } catch (cause) {
      throw new WorkspaceError('invalid-response', `“${id}” returned an unexpected result.`, { category: 'internal', diagnostics: cause.message, cause });
    }
  }

  clear() {
    this.#confirmations.clear();
  }

  #operation(id) {
    if (typeof id !== 'string' || !Object.hasOwn(this.#operations, id)) throw validationError('Unknown workspace operation.');
    return this.#operations[id];
  }
}
