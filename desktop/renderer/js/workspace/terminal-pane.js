import { FitAddon } from '../../vendor/addon-fit.mjs';
import { SearchAddon } from '../../vendor/addon-search.mjs';
import { Terminal } from '../../vendor/xterm.mjs';
import { h } from '../dom.js';
import { showProblem, ws } from './api.js';
import { iconButton } from './widgets.js';

const panes = new Map();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  window.gitWorkflow.workspace.onTerminalData((message) => panes.get(message.id)?.receive(message));
}

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const THEMES = {
  dark: { background: '#0e0f13', foreground: '#eceef3', cursor: '#a99cff', cursorAccent: '#0e0f13', selectionBackground: '#4a4680', black: '#3b3e4a', red: '#ff6b78', green: '#3ecf8e', yellow: '#f7b955', blue: '#6aaeff', magenta: '#c792ff', cyan: '#5cd1d8', white: '#d8dbe4', brightBlack: '#7b8091', brightRed: '#ff8f99', brightGreen: '#6fe0ad', brightYellow: '#ffd07f', brightBlue: '#93c5ff', brightMagenta: '#dab6ff', brightCyan: '#8be3e8', brightWhite: '#ffffff' },
  light: { background: '#f7f8fa', foreground: '#15171d', cursor: '#5a43e8', cursorAccent: '#f7f8fa', selectionBackground: '#cfc8ff', black: '#15171d', red: '#c22a39', green: '#127a49', yellow: '#8f5a00', blue: '#1f5fc4', magenta: '#7238c4', cyan: '#0b7480', white: '#5d6373', brightBlack: '#6b7182', brightRed: '#dc3545', brightGreen: '#17995c', brightYellow: '#a86a05', brightBlue: '#1f6fe0', brightMagenta: '#8146d6', brightCyan: '#0f8a98', brightWhite: '#15171d' },
};

function safeDocument() {
  const sheets = new Set();
  const styleElement = () => {
    const sheet = new CSSStyleSheet();
    const node = Document.prototype.createElement.call(document, 'template');
    sheets.add(sheet);
    document.adoptedStyleSheets.push(sheet);
    Object.defineProperty(node, 'textContent', { get: () => '', set: (text) => sheet.replaceSync(text) });
    return node;
  };
  const element = (tag, options) => {
    if (tag === 'style') return styleElement();
    const node = document.createElement(tag, options);
    node.setAttribute = (name, value) => {
      if (name === 'style') node.style.cssText = value;
      else Element.prototype.setAttribute.call(node, name, value);
    };
    return node;
  };
  return {
    document: new Proxy(document, {
      get: (target, key) => {
        if (key === 'createElement') return element;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    during: (task) => {
      document.createElement = (tag, options) => (tag === 'style' ? styleElement() : Document.prototype.createElement.call(document, tag, options));
      try {
        task();
      } finally {
        delete document.createElement;
      }
    },
    dispose: () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => !sheets.has(sheet));
    },
  };
}

export class TerminalPane {
  #terminal;
  #fit = new FitAddon();
  #finder = new SearchAddon();
  #observer;
  #host;
  #safe = safeDocument();
  #offset = 0;
  #early = [];
  #attached = false;
  #disposed = false;
  #queue = Promise.resolve();
  #scheme = window.matchMedia('(prefers-color-scheme: dark)');
  #settings;
  #resized = null;

  constructor(id, { settings, onFocus, onKey }) {
    listen();
    this.id = id;
    this.#settings = settings;
    this.#host = h('div', { class: 'ws-term-host' });
    this.input = h('input', { type: 'search', placeholder: 'Find in terminal', 'aria-label': 'Find in terminal', onInput: () => this.#find('next', true), onKeydown: (event) => this.#findKey(event) });
    this.finder = h('div', { class: 'ws-term-find', hidden: true }, this.input, iconButton('arrowUp', 'Previous match', () => this.#find('previous')), iconButton('arrowDown', 'Next match', () => this.#find('next')), iconButton('close', 'Close search', () => this.closeFind()));
    this.node = h('div', { class: 'ws-term', onFocusin: onFocus }, this.#host, this.finder);
    this.#host.addEventListener('focusin', () => window.gitWorkflow?.terminalFocus?.(true));
    this.#host.addEventListener('focusout', () => window.gitWorkflow?.terminalFocus?.(false));
    this.#terminal = new Terminal({ ...this.#options(settings), documentOverride: this.#safe.document, allowProposedApi: true, allowTransparency: false, convertEol: false, macOptionIsMeta: false });
    this.#terminal.loadAddon(this.#fit);
    this.#terminal.loadAddon(this.#finder);
    this.#terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      if (onKey(event)) return false;
      return !this.#clipboardKey(event);
    });
    this.#terminal.onData((data) => this.#write(data));
    this.#terminal.onResize(({ cols, rows }) => {
      clearTimeout(this.#resized);
      this.#resized = setTimeout(() => void ws('terminals.resize', { id, cols, rows }).catch(() => {}), 60);
    });
    this.#observer = new ResizeObserver(() => this.fit());
    this.#scheme.addEventListener('change', this.#themeChanged);
    panes.set(id, this);
  }

  async open() {
    this.#safe.during(() => this.#terminal.open(this.#host));
    this.#observer.observe(this.#host);
    this.fit();
    try {
      const { data, offset, session } = await ws('terminals.attach', { id: this.id });
      if (this.#disposed) return;
      this.#terminal.write(data);
      this.#offset = offset;
      this.#attached = true;
      for (const message of this.#early.splice(0)) this.receive(message);
      if (session.status === 'active') void ws('terminals.resize', { id: this.id, cols: this.#terminal.cols, rows: this.#terminal.rows }).catch(() => {});
    } catch (error) {
      showProblem(error);
    }
  }

  receive(message) {
    if (!this.#attached) {
      this.#early.push(message);
      return;
    }
    const { data, offset } = message;
    const start = offset - data.length;
    const fresh = start >= this.#offset ? data : data.slice(this.#offset - start);
    this.#offset = Math.max(this.#offset, offset);
    this.#terminal.write(fresh, () => {
      if (!this.#disposed) void ws('terminals.acknowledge', { id: this.id, count: data.length }).catch(() => {});
    });
  }

  fit() {
    if (this.#host.clientWidth > 20 && this.#host.clientHeight > 20) this.#fit.fit();
  }

  focus() {
    this.#terminal.focus();
  }

  clear() {
    this.#terminal.clear();
  }

  configure(settings) {
    this.#settings = settings;
    Object.assign(this.#terminal.options, this.#options(settings));
    this.fit();
  }

  openFind() {
    this.finder.hidden = false;
    this.input.focus();
    this.input.select();
  }

  closeFind() {
    this.finder.hidden = true;
    this.#finder.clearDecorations();
    this.focus();
  }

  screen() {
    const buffer = this.#terminal.buffer.active;
    return Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true) ?? '').join('\n').trim();
  }

  selection() {
    return this.#terminal.getSelection();
  }

  paste(text) {
    this.#terminal.paste(text);
  }

  dispose({ detach = true } = {}) {
    if (this.#disposed) return;
    this.#disposed = true;
    panes.delete(this.id);
    clearTimeout(this.#resized);
    this.#observer.disconnect();
    this.#scheme.removeEventListener('change', this.#themeChanged);
    this.#terminal.dispose();
    this.#safe.dispose();
    this.node.remove();
    if (detach) void ws('terminals.detach', { id: this.id }).catch(() => {});
  }

  #themeChanged = () => {
    this.#terminal.options.theme = this.#theme(this.#settings);
  };

  #theme(settings) {
    const dark = settings.theme === 'app' ? this.#scheme.matches : settings.theme === 'dark';
    return THEMES[dark ? 'dark' : 'light'];
  }

  #options(settings) {
    return { fontFamily: settings.fontFamily || css('--mono'), fontSize: settings.fontSize, cursorStyle: settings.cursorStyle, cursorBlink: settings.cursorBlink, scrollback: settings.scrollback, theme: this.#theme(settings) };
  }

  #write(data) {
    const send = async () => {
      for (let from = 0; from < data.length; from += 500_000) await ws('terminals.write', { id: this.id, data: data.slice(from, from + 500_000) });
    };
    this.#queue = this.#queue.then(send).catch((error) => {
      if (error.code !== 'session-disconnected') showProblem(error);
    });
  }

  #clipboardKey(event) {
    const mac = window.gitWorkflow.platform === 'darwin';
    if (mac || !event.ctrlKey || !event.shiftKey || event.code !== 'KeyC') return false;
    const text = this.#terminal.getSelection();
    if (text) void window.gitWorkflow.invoke('clipboard.writeText', { text });
    event.preventDefault();
    return true;
  }

  #find(direction, incremental = false) {
    const query = this.input.value;
    const options = { incremental, decorations: { matchOverviewRuler: '#f7b955', activeMatchColorOverviewRuler: '#ff6b78', matchBackground: '#6b5a2a', activeMatchBackground: '#8d5a1a' } };
    const found = !query || (direction === 'next' ? this.#finder.findNext(query, options) : this.#finder.findPrevious(query, options));
    this.input.classList.toggle('no-match', !found);
  }

  #findKey(event) {
    if (event.key === 'Escape') this.closeFind();
    else if (event.key === 'Enter') this.#find(event.shiftKey ? 'previous' : 'next');
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
}
