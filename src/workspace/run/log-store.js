import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { LogFileWriter, readLogFile } from './log-file.js';

export class LogBuffer {
  #lines = [];
  #limit;
  #listeners = new Set();
  #sequence = 0;
  #writer;

  constructor({ limit = 5000, writer = null, initial = [] } = {}) {
    this.#limit = limit;
    this.#writer = writer;
    this.#add(initial);
  }

  push(lines, { persist = true } = {}) {
    if (!lines.length) return;
    const added = this.#add(lines);
    if (persist) this.#writer?.write(lines);
    for (const listener of this.#listeners) listener(added);
  }

  system(text, severity = 'info') {
    this.push([{ at: Date.now(), stream: 'system', severity, text }]);
  }

  tail(limit = this.#limit) {
    return this.#lines.slice(-limit);
  }

  get length() {
    return this.#lines.length;
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  flush() {
    return this.#writer?.flush() ?? Promise.resolve();
  }

  flushSync() {
    this.#writer?.flushSync();
  }

  #add(lines) {
    const added = lines.map((line) => ({ ...line, seq: (this.#sequence += 1) }));
    this.#lines.push(...added);
    if (this.#lines.length > this.#limit * 1.2) this.#lines = this.#lines.slice(-this.#limit);
    return added;
  }
}

export class LogStore {
  #dir;
  #settings;

  constructor({ dir, settings }) {
    this.#dir = dir;
    this.#settings = settings;
  }

  fileOf(id) {
    return path.join(this.#dir, `${id}.log`);
  }

  get maxBytes() {
    return this.#settings.get('logs').fileSizeMb * 1024 * 1024;
  }

  create(id, { persist = true, restore = false } = {}) {
    const limit = this.#settings.get('logs').bufferLines;
    return new LogBuffer({ limit, writer: persist ? new LogFileWriter({ file: this.fileOf(id), maxBytes: this.maxBytes }) : null, initial: restore ? readLogFile(this.fileOf(id), limit) : [] });
  }

  read(id, limit = this.#settings.get('logs').bufferLines) {
    return readLogFile(this.fileOf(id), limit).map((line, index) => ({ ...line, seq: index + 1 }));
  }

  remove(id) {
    for (const suffix of ['', '.1']) rmSync(`${this.fileOf(id)}${suffix}`, { force: true });
  }

  prune(keepIds, liveIds = new Set()) {
    const oldest = Date.now() - this.#settings.get('logs').retentionDays * 86_400_000;
    let names = [];
    try {
      names = readdirSync(this.#dir);
    } catch {}
    for (const name of names) {
      const file = path.join(this.#dir, name);
      const id = name.replace(/\.log(\.1)?$/, '');
      if (name === id) continue;
      try {
        if (!keepIds.has(id) || (!liveIds.has(id) && statSync(file).mtimeMs < oldest)) rmSync(file, { force: true });
      } catch {}
    }
  }
}
