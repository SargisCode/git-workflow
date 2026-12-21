import { processError } from '../core/errors.js';

export const STATES = ['idle', 'starting', 'running', 'stopping', 'stopped', 'exited', 'failed', 'unknown'];

const TRANSITIONS = {
  idle: ['starting'],
  starting: ['running', 'failed', 'exited', 'stopping', 'unknown'],
  running: ['stopping', 'exited', 'failed', 'unknown'],
  stopping: ['stopped', 'failed', 'unknown'],
  stopped: [],
  exited: [],
  failed: [],
  unknown: ['running', 'stopping', 'stopped', 'exited', 'failed'],
};

export const isLive = (state) => state === 'starting' || state === 'running' || state === 'stopping';

export const canTransition = (from, to) => Boolean(TRANSITIONS[from]?.includes(to));

export class StateMachine {
  #state;
  #onChange;

  constructor({ state = 'idle', onChange = () => {} } = {}) {
    this.#state = state;
    this.#onChange = onChange;
  }

  get state() {
    return this.#state;
  }

  to(next) {
    if (!canTransition(this.#state, next)) throw processError('invalid-transition', `A process cannot go from ${this.#state} to ${next}.`);
    const previous = this.#state;
    this.#state = next;
    this.#onChange(next, previous);
    return next;
  }
}
