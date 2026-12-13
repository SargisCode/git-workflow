export class ReadWriteLock {
  #readers = 0;
  #writing = false;
  #queue = [];

  get state() {
    return { readers: this.#readers, writing: this.#writing, waiting: this.#queue.length };
  }

  read(task) {
    return this.#acquire('read', task);
  }

  write(task) {
    return this.#acquire('write', task);
  }

  #acquire(mode, task) {
    return new Promise((resolve, reject) => {
      this.#queue.push({ mode, start: () => this.#start(mode, task, resolve, reject) });
      this.#drain();
    });
  }

  #start(mode, task, resolve, reject) {
    if (mode === 'write') this.#writing = true;
    else this.#readers += 1;
    Promise.resolve()
      .then(task)
      .then(resolve, reject)
      .finally(() => {
        if (mode === 'write') this.#writing = false;
        else this.#readers -= 1;
        this.#drain();
      });
  }

  #drain() {
    while (this.#queue.length && !this.#writing) {
      const next = this.#queue[0];
      if (next.mode === 'write') {
        if (this.#readers > 0) return;
        this.#queue.shift();
        next.start();
        return;
      }
      this.#queue.shift();
      next.start();
    }
  }
}

export class LockRegistry {
  #locks = new Map();

  for(key) {
    let lock = this.#locks.get(key);
    if (!lock) {
      lock = new ReadWriteLock();
      this.#locks.set(key, lock);
    }
    return lock;
  }

  run(key, mode, task) {
    const lock = this.for(key);
    return mode === 'read' ? lock.read(task) : lock.write(task);
  }
}
