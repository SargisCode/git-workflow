import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { Redactor } from '../core/redact.js';

const MAX_LINE = 16 * 1024;
const PARTIAL_FLUSH_MS = 400;
const LEVELS = [
  ['error', /\b(error|fatal|panic|exception|critical|ERR!|EADDRINUSE|ECONNREFUSED)\b/i],
  ['warning', /\b(warn(ing)?|deprecated)\b/i],
  ['debug', /\b(debug|trace|verbose)\b/i],
];

export function severityOf(text, stream = 'stdout') {
  const head = text.slice(0, 400);
  if (/\b(0|no) errors?\b/i.test(head)) return 'info';
  return LEVELS.find(([, pattern]) => pattern.test(head))?.[0] ?? (stream === 'system' ? 'debug' : 'info');
}

export class LineAssembler {
  #streams = new Map();
  #redactor;
  #emit;
  #timer = null;

  constructor({ redactor = new Redactor(), emit }) {
    this.#redactor = redactor;
    this.#emit = emit;
  }

  write(stream, chunk) {
    let state = this.#streams.get(stream);
    if (!state) {
      state = { decoder: new StringDecoder('utf8'), text: '' };
      this.#streams.set(stream, state);
    }
    state.text += typeof chunk === 'string' ? chunk : state.decoder.write(chunk);
    const parts = state.text.split(/\r\n|\n/);
    state.text = parts.pop();
    const lines = parts.map((part) => this.#line(stream, part));
    while (state.text.length > MAX_LINE) {
      const cut = MAX_LINE - this.#redactor.heldBack(state.text.slice(0, MAX_LINE));
      lines.push(this.#line(stream, state.text.slice(0, cut)));
      state.text = state.text.slice(cut);
    }
    if (lines.length) this.#emit(lines);
    if (state.text && !this.#timer) {
      this.#timer = setTimeout(() => this.#flushPartial(), PARTIAL_FLUSH_MS);
      this.#timer.unref?.();
    }
  }

  end() {
    clearTimeout(this.#timer);
    this.#timer = null;
    for (const [stream, state] of this.#streams) {
      const rest = state.text + state.decoder.end();
      state.text = '';
      if (rest) this.#emit([this.#line(stream, rest)]);
    }
  }

  #flushPartial() {
    this.#timer = null;
    for (const [stream, state] of this.#streams) {
      if (!state.text) continue;
      const cut = state.text.length - this.#redactor.heldBack(state.text);
      if (cut <= 0) continue;
      const ready = state.text.slice(0, cut);
      state.text = state.text.slice(cut);
      this.#emit([this.#line(stream, ready)]);
    }
  }

  #line(stream, raw) {
    const lastFrame = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const visible = lastFrame.slice(lastFrame.lastIndexOf('\r') + 1);
    const text = this.#redactor.redact(stripVTControlCharacters(visible)).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    return { at: Date.now(), stream, severity: severityOf(text, stream), text };
  }
}
