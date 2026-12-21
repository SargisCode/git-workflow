import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { appendFile, open, rename, stat } from 'node:fs/promises';
import path from 'node:path';

const FLUSH_MS = 150;

const encode = (lines) => `${lines.map((line) => JSON.stringify([line.at, line.stream, line.severity, line.text])).join('\n')}\n`;

const decode = (text) =>
  text.split('\n').flatMap((row) => {
    if (!row) return [];
    try {
      const [at, stream, severity, content] = JSON.parse(row);
      return [{ at, stream, severity, text: content }];
    } catch {
      return [];
    }
  });

export class LogFileWriter {
  #file;
  #maxBytes;
  #pending = [];
  #size;
  #timer = null;
  #chain = Promise.resolve();

  constructor({ file, maxBytes }) {
    this.#file = file;
    this.#maxBytes = maxBytes;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.#size = existsSync(file) ? statSync(file).size : 0;
  }

  write(lines) {
    this.#pending.push(...lines);
    this.#timer ??= setTimeout(() => void this.flush(), FLUSH_MS);
  }

  flush() {
    clearTimeout(this.#timer);
    this.#timer = null;
    const lines = this.#pending;
    this.#pending = [];
    if (lines.length) this.#chain = this.#chain.then(() => this.#append(lines)).catch(() => {});
    return this.#chain;
  }

  flushSync() {
    clearTimeout(this.#timer);
    this.#timer = null;
    const lines = this.#pending;
    this.#pending = [];
    if (!lines.length) return;
    try {
      if (this.#size > this.#maxBytes) renameSync(this.#file, `${this.#file}.1`);
      appendFileSync(this.#file, encode(lines), { mode: 0o600 });
    } catch {}
  }

  async #append(lines) {
    const text = encode(lines);
    if (this.#size > 0 && this.#size + text.length > this.#maxBytes) {
      await rename(this.#file, `${this.#file}.1`);
      this.#size = 0;
    }
    await appendFile(this.#file, text, { mode: 0o600 });
    this.#size += Buffer.byteLength(text);
  }
}

export function readLogFile(file, limit) {
  const read = (name) => {
    try {
      return decode(readFileSync(name, 'utf8'));
    } catch {
      return [];
    }
  };
  const current = read(file);
  return (current.length >= limit ? current : [...read(`${file}.1`), ...current]).slice(-limit);
}

export class LogFileTail {
  #file;
  #offset;
  #inode = null;
  #emit;
  #busy = false;
  #timer;

  constructor({ file, emit, interval = 200, fromEnd = false }) {
    this.#file = file;
    this.#emit = emit;
    this.#offset = 0;
    if (fromEnd && existsSync(file)) {
      const info = statSync(file);
      this.#offset = info.size;
      this.#inode = info.ino;
    }
    this.#timer = setInterval(() => void this.poll(), interval);
    this.#timer.unref?.();
  }

  async poll() {
    if (this.#busy) return;
    this.#busy = true;
    try {
      const info = await stat(this.#file);
      if (this.#inode !== null && (info.ino !== this.#inode || info.size < this.#offset)) {
        await this.#read(`${this.#file}.1`);
        this.#offset = 0;
      }
      this.#inode = info.ino;
      await this.#read(this.#file);
    } catch {
    } finally {
      this.#busy = false;
    }
  }

  async stop() {
    clearInterval(this.#timer);
    while (this.#busy) await new Promise((resolve) => setTimeout(resolve, 10));
    await this.poll();
  }

  async #read(file) {
    const handle = await open(file, 'r').catch(() => null);
    if (!handle) return;
    try {
      const { size } = await handle.stat();
      if (size <= this.#offset) return;
      const buffer = Buffer.alloc(Math.min(size - this.#offset, 4 * 1024 * 1024));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.#offset);
      const chunk = buffer.subarray(0, bytesRead);
      const end = chunk.lastIndexOf(10) + 1;
      if (!end) return;
      this.#offset += end;
      const lines = decode(chunk.subarray(0, end).toString('utf8'));
      if (lines.length) this.#emit(lines);
    } finally {
      await handle.close();
    }
  }
}
