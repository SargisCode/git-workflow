import { h, icon, replace } from '../dom.js';
import { toast } from '../ui.js';
import { attempt, ws } from './api.js';
import { clock, iconButton, menuButton, stamp } from './widgets.js';

const followers = new Map();
const early = new Map();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  window.gitWorkflow.workspace.onLogLines((batch) => {
    const follower = followers.get(batch.followId);
    if (follower) return follower(batch);
    if (early.size > 20) early.delete(early.keys().next().value);
    early.set(batch.followId, [...(early.get(batch.followId) ?? []), batch]);
    return undefined;
  });
}

const VISIBLE = 2000;
const LEVELS = { all: 0, warning: 1, error: 2 };
const LABELS = { warning: 'Warning', error: 'Error' };
const RANK = { debug: 0, info: 0, warning: 1, error: 2 };

export class LogView {
  #source = null;
  #lines = [];
  #followId = null;
  #generation = 0;
  #follow = true;
  #limit;
  #clearedAt = -1;
  #frame = null;
  #pending = [];
  #dropped = 0;
  #paused = false;

  constructor({ limit = 5000 } = {}) {
    listen();
    this.#limit = limit;
    this.search = h('input', { type: 'search', placeholder: 'Search the log', 'aria-label': 'Search the log', spellcheck: 'false', onInput: () => this.#redraw() });
    this.level = h('select', { 'aria-label': 'Severity', onChange: () => this.#redraw() }, h('option', { value: 'all' }, 'All lines'), h('option', { value: 'warning' }, 'Warnings and errors'), h('option', { value: 'error' }, 'Errors'));
    this.stream = '';
    this.times = localStorage.getItem('ws.log.times') !== 'off';
    this.followButton = iconButton('arrowDown', 'Scroll to new lines automatically', () => this.#setFollow(!this.#follow), { label: 'Auto-scroll' });
    this.pauseButton = iconButton('pause', 'Pause the output', () => this.#setPaused(!this.#paused), { label: 'Pause' });
    this.count = h('span', { class: 'ws-sub tabular ws-log-count' });
    this.list = h('div', { class: `ws-log${this.times ? '' : ' no-times'}`, tabindex: '0', role: 'log', 'aria-label': 'Log output', onScroll: () => this.#scrolled() });
    this.node = h(
      'section',
      { class: 'ws-logview' },
      h('div', { class: 'ws-log-tools' }, h('label', { class: 'search-input' }, icon('search'), this.search), this.level, this.count, h('span', { class: 'grow' }), this.pauseButton, this.followButton, iconButton('copy', 'Copy visible lines', () => this.#copy()), menuButton('More for this log', () => this.#options())),
      this.list,
    );
    this.#setFollow(true);
  }

  #options() {
    const stream = (value, label) => ({ label, icon: this.stream === value ? 'check' : 'circle', run: () => {
      this.stream = value;
      this.#redraw();
    } });
    return [
      stream('', 'All output'),
      stream('stdout', 'Standard output only'),
      stream('stderr', 'Standard error only'),
      '-',
      { label: this.times ? 'Hide times' : 'Show times', icon: 'clock', run: () => {
        this.times = !this.times;
        localStorage.setItem('ws.log.times', this.times ? 'on' : 'off');
        this.list.classList.toggle('no-times', !this.times);
      } },
      { label: 'Export the log…', icon: 'external', run: () => this.#export() },
      { label: 'Clear this view', icon: 'close', title: 'The log itself is kept', run: () => this.#clear() },
    ];
  }

  async open(source) {
    if (source && this.#source && source.kind === this.#source.kind && source.id === this.#source.id) return;
    const generation = ++this.#generation;
    this.#release();
    this.#source = source;
    this.#paused = false;
    this.pauseButton.classList.remove('on');
    replace(this.pauseButton, icon('pause'), h('span', { class: 'btn-label' }, 'Pause'));
    this.#lines = [];
    this.#clearedAt = -1;
    this.#dropped = 0;
    this.#redraw();
    if (!source) return;
    const result = await attempt(() => ws('logs.follow', { kind: source.kind, id: source.id, limit: Math.min(this.#limit, 100_000) }));
    if (!result.ok) return;
    const { followId, lines } = result.value;
    if (generation !== this.#generation) {
      void ws('logs.unfollow', { followId }).catch(() => {});
      return;
    }
    this.#followId = followId;
    followers.set(followId, (batch) => this.#receive(batch));
    this.#add(lines);
    for (const batch of early.get(followId) ?? []) this.#receive(batch);
    early.delete(followId);
    this.#redraw();
  }

  close() {
    this.#generation += 1;
    this.#source = null;
    this.#release();
  }

  #release() {
    cancelAnimationFrame(this.#frame);
    this.#frame = null;
    this.#pending = [];
    if (!this.#followId) return;
    followers.delete(this.#followId);
    void ws('logs.unfollow', { followId: this.#followId }).catch(() => {});
    this.#followId = null;
  }

  #receive(batch) {
    const last = this.#lines.at(-1)?.seq ?? 0;
    const fresh = batch.lines.filter((line) => line.seq > last);
    this.#dropped += batch.dropped;
    this.#add(fresh);
    if (this.#paused) {
      this.#summary();
      return;
    }
    this.#pending.push(...fresh);
    this.#frame ??= requestAnimationFrame(() => this.#append());
  }

  #add(lines) {
    this.#lines.push(...lines);
    if (this.#lines.length > this.#limit * 1.2) this.#lines = this.#lines.slice(-this.#limit);
  }

  #matches(line) {
    if (line.seq <= this.#clearedAt) return false;
    if (RANK[line.severity] < LEVELS[this.level.value]) return false;
    if (this.stream && line.stream !== this.stream) return false;
    const query = this.search.value.toLowerCase();
    return !query || line.text.toLowerCase().includes(query);
  }

  #append() {
    this.#frame = null;
    const lines = this.#pending.filter((line) => this.#matches(line));
    this.#pending = [];
    if (this.list.querySelector('.ws-none')) replace(this.list);
    this.list.append(...lines.map((line) => this.#row(line)));
    while (this.list.childElementCount > VISIBLE) this.list.firstElementChild.remove();
    this.#summary();
    if (this.#follow) this.list.scrollTop = this.list.scrollHeight;
  }

  #redraw() {
    const lines = this.#lines.filter((line) => this.#matches(line)).slice(-VISIBLE);
    this.#pending = [];
    replace(this.list, lines.length ? lines.map((line) => this.#row(line)) : h('div', { class: 'ws-none' }, this.#lines.length ? 'No line matches.' : 'No output yet.'));
    this.#summary();
    if (this.#follow) this.list.scrollTop = this.list.scrollHeight;
  }

  #summary() {
    const filtered = this.search.value || this.level.value !== 'all' || this.stream;
    const shown = this.list.querySelector('.ws-none') ? 0 : this.list.childElementCount;
    const parts = [`${filtered ? `${shown} of ` : ''}${this.#lines.length} lines`, this.#paused ? 'paused' : null, this.#dropped ? `${this.#dropped} skipped because output was too fast` : null];
    this.count.textContent = parts.filter(Boolean).join(', ');
  }

  #row(line) {
    const query = this.search.value.toLowerCase();
    return h('div', { class: `ws-line ${line.severity} ${line.stream}` }, h('time', { title: stamp(line.at) }, clock(line.at)), LABELS[line.severity] ? h('span', { class: 'ws-line-level' }, LABELS[line.severity]) : null, h('span', { class: 'ws-line-text' }, query ? highlight(line.text, query) : line.text));
  }

  #setPaused(value) {
    this.#paused = value;
    replace(this.pauseButton, icon(value ? 'play' : 'pause'), h('span', { class: 'btn-label' }, value ? 'Resume' : 'Pause'));
    this.pauseButton.title = value ? 'Show the lines that arrived while paused' : 'Pause the output';
    this.pauseButton.setAttribute('aria-label', this.pauseButton.title);
    this.pauseButton.classList.toggle('on', value);
    if (!value) this.#redraw();
  }

  focusSearch() {
    this.search.focus();
    this.search.select();
  }

  #setFollow(value) {
    this.#follow = value;
    this.followButton.classList.toggle('on', value);
    this.followButton.setAttribute('aria-pressed', String(value));
    if (value) this.list.scrollTop = this.list.scrollHeight;
  }

  #scrolled() {
    const atEnd = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 30;
    if (atEnd !== this.#follow) this.#setFollow(atEnd);
  }

  #clear() {
    this.#clearedAt = this.#lines.at(-1)?.seq ?? -1;
    this.#redraw();
  }

  async #copy() {
    const text = this.#lines.filter((line) => this.#matches(line)).map((line) => line.text).join('\n');
    if (!text) return;
    const response = await window.gitWorkflow.invoke('clipboard.writeText', { text });
    toast(response.ok ? 'success' : 'error', response.ok ? 'Copied the log.' : response.error.message);
  }

  async #export() {
    if (!this.#source) return;
    const { kind, id, name = 'log' } = this.#source;
    await attempt(async () => {
      const saved = await ws('logs.export', { kind, id, name });
      if (saved) toast('success', `Saved to ${saved.path}`);
    });
  }
}

function highlight(text, query) {
  const parts = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(query); at !== -1 && parts.length < 200; at = lower.indexOf(query, from)) {
    parts.push(text.slice(from, at), h('mark', {}, text.slice(at, at + query.length)));
    from = at + query.length;
  }
  return [...parts, text.slice(from)];
}

export function logPanel(source, title = null) {
  const view = new LogView();
  void view.open(source);
  return { view, node: h('div', { class: 'ws-logpanel' }, title ? h('div', { class: 'ws-panel-title' }, icon('log'), title) : null, view.node) };
}
