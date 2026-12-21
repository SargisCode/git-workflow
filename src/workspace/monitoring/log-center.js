import { stripVTControlCharacters } from 'node:util';
import { validationError } from '../core/errors.js';
import { newId } from '../core/ids.js';

const BATCH_MS = 100;
const MAX_BATCH = 1000;

const splitId = (id) => {
  const index = id.indexOf('/');
  return index === -1 ? [id, []] : [id.slice(0, index), [id.slice(index + 1)]];
};

export class LogCenter {
  #sources;
  #followers = new Map();
  #listeners = new Set();

  constructor({ processes, jobs, docker, compose, orchestration, activity, terminals }) {
    this.#sources = {
      execution: { read: (id, limit) => processes.getExecutionLogs(id, limit), follow: (id, listener) => processes.followLogs(id, listener) },
      job: { read: (id, limit) => jobs.logs(id, limit), follow: (id, listener) => jobs.follow(id, listener) },
      environment: { read: (id, limit) => orchestration.getEnvironmentLogs(id, limit), follow: (id, listener) => orchestration.followEnvironmentLogs(id, listener) },
      application: { read: (_id, limit) => activity.log.tail(limit), follow: (_id, listener) => activity.log.subscribe(listener) },
      terminal: { read: (id, limit) => terminalLines(terminals.transcript(id)).slice(-limit), follow: () => () => {} },
      container: { read: (id, limit) => docker.getContainerLogs(id, { tail: limit }), follow: (id, listener, options) => docker.followContainerLogs(id, listener, options), streamsHistory: true },
      compose: {
        read: (id, limit) => compose.getComposeLogs(splitId(id)[0], { services: splitId(id)[1], tail: limit }),
        follow: (id, listener, options) => compose.followComposeLogs(splitId(id)[0], listener, { services: splitId(id)[1], ...options }),
        streamsHistory: true,
      },
    };
  }

  onLines(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  read({ kind, id }, limit = 1000) {
    return this.#source(kind).read(id, limit);
  }

  async follow({ kind, id }, limit = 1000) {
    const source = this.#source(kind);
    const followId = newId();
    const follower = { pending: [], dropped: 0, sequence: 0, timer: null, stop: () => {} };
    const receive = (lines) => {
      follower.pending.push(...lines.map((line) => (line.seq ? line : { ...line, seq: (follower.sequence += 1) })));
      if (follower.pending.length > MAX_BATCH) {
        follower.dropped += follower.pending.length - MAX_BATCH;
        follower.pending = follower.pending.slice(-MAX_BATCH);
      }
      follower.timer ??= setTimeout(() => this.#flush(followId), BATCH_MS);
    };
    this.#followers.set(followId, follower);
    try {
      const lines = source.streamsHistory ? [] : await source.read(id, limit);
      follower.stop = source.follow(id, receive, { tail: limit, onEnd: () => this.#send({ followId, lines: [], dropped: 0, ended: true }) });
      return { followId, lines };
    } catch (error) {
      this.#followers.delete(followId);
      throw error;
    }
  }

  unfollow(followId) {
    const follower = this.#followers.get(followId);
    if (!follower) return false;
    clearTimeout(follower.timer);
    follower.stop();
    this.#followers.delete(followId);
    return true;
  }

  unfollowAll() {
    for (const followId of [...this.#followers.keys()]) this.unfollow(followId);
  }

  async export({ kind, id }, { format = 'text', limit = 100_000 } = {}) {
    const lines = await this.read({ kind, id }, limit);
    if (format === 'json') return `${JSON.stringify(lines.map(({ at, stream, severity, text }) => ({ time: new Date(at).toISOString(), stream, severity, text })), null, 2)}\n`;
    return `${lines.map((line) => `${new Date(line.at).toISOString()} ${line.stream.padEnd(6)} ${line.text}`).join('\n')}\n`;
  }

  #flush(followId) {
    const follower = this.#followers.get(followId);
    if (!follower) return;
    follower.timer = null;
    const { pending, dropped } = follower;
    follower.pending = [];
    follower.dropped = 0;
    this.#send({ followId, lines: pending, dropped, ended: false });
  }

  #send(batch) {
    for (const listener of this.#listeners) listener(batch);
  }

  #source(kind) {
    const source = this.#sources[kind];
    if (!source) throw validationError(`Unknown log source “${kind}”.`);
    return source;
  }
}

function terminalLines(text) {
  return stripVTControlCharacters(text)
    .split(/\r?\n/)
    .map((line, index) => ({ seq: index + 1, at: Date.now(), stream: 'stdout', severity: 'info', text: line.slice(line.lastIndexOf('\r') + 1) }));
}
