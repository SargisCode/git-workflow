import { UsageError } from '../utils/errors.js';
import { assertExpectedState, assertNoExternalGit } from './guards.js';
import { LockRegistry } from './lock.js';
import { OperationManager } from './operations.js';

export const Mode = Object.freeze({ READ: 'read', WRITE: 'write', DESTRUCTIVE: 'destructive' });

const MODES = new Set(Object.values(Mode));

export class ExecutionEngine {
  #operations;
  #locks = new LockRegistry();

  constructor({ operations = new OperationManager() } = {}) {
    this.#operations = operations;
  }

  get operations() {
    return this.#operations;
  }

  lockFor(repo) {
    return this.#locks.for(repo.commonDir);
  }

  run({ repo, type, mode = Mode.WRITE, label, timeout = null, cancellable = true, expect = null, keep }, task) {
    if (!MODES.has(mode)) throw new UsageError(`Unknown operation mode "${mode}".`);
    if (!repo) throw new UsageError('Open a repository first.');
    const kind = mode === Mode.READ ? 'read' : 'write';
    return this.#locks.run(repo.commonDir, kind, () =>
      this.#operations.run({ type, kind, label, repository: repo.root, timeout, cancellable, keep }, async (operation) => {
        if (mode !== Mode.READ) assertNoExternalGit(repo);
        if (mode === Mode.DESTRUCTIVE) await assertExpectedState(repo, expect);
        return task(operation);
      }),
    );
  }
}
