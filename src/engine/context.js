import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

export function currentOperation() {
  return storage.getStore() ?? null;
}

export function withOperation(operation, task) {
  return storage.run(operation, task);
}
