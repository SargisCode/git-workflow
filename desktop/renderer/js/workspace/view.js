import { h, icon, replace } from '../dom.js';
import { button } from '../dom.js';
import { moduleOf, moduleTile } from '../modules.js';

export class WorkspaceView {
  app;
  root = null;
  #cleanups = [];
  #builtFor = null;

  constructor(app) {
    this.app = app;
  }

  get store() {
    return this.app.store;
  }

  get data() {
    return this.app.store.data;
  }

  get mounted() {
    return Boolean(this.root?.isConnected);
  }

  async render(container) {
    if (!this.store.loaded && !this.store.problem) replace(container, h('div', { class: 'empty-state loading', role: 'status' }, icon('loader'), h('span', {}, 'Opening the workspace…')));
    if (!this.store.loaded) await this.store.refresh();
    if (this.app.locked || this.app.activeView !== this) return;
    if (this.store.problem && !this.store.loaded) {
      const { problem } = this.store;
      replace(container, h('div', { class: 'empty-state' }, icon('alert'), h('strong', {}, 'The workspace could not be opened'), h('span', {}, problem.message), problem.hint ? h('span', {}, problem.hint) : null, problem.diagnostics ? h('code', { class: 'selectable' }, problem.diagnostics) : null, h('span', {}, 'Everything in Git keeps working.'), button('Try again', { onClick: () => this.render(container) })));
      return;
    }
    if (this.mounted && this.#builtFor === container) {
      this.update();
      return;
    }
    this.unmount();
    this.root = h('div', { class: `ws ws-${this.name}` });
    this.#builtFor = container;
    replace(container, this.root);
    this.mount();
    this.keep(this.store.subscribe(() => this.mounted && this.update()));
    this.update();
  }

  unmount() {
    for (const cleanup of this.#cleanups.splice(0)) cleanup();
    this.unmounted?.();
    this.root = null;
    this.#builtFor = null;
  }

  keep(cleanup) {
    this.#cleanups.push(cleanup);
  }

  every(interval, task) {
    let stopped = false;
    let timer = null;
    const run = async () => {
      if (stopped) return;
      if (document.visibilityState === 'visible') await task().catch(() => {});
      if (!stopped) timer = setTimeout(run, interval());
    };
    void run();
    this.keep(() => {
      stopped = true;
      clearTimeout(timer);
    });
  }

  mount() {}

  update() {}
}

export function pageBar(main, ...actions) {
  return h('div', { class: 'page-bar' }, h('div', { class: 'page-bar-main' }, main), actions.length ? h('div', { class: 'page-actions' }, actions) : null);
}

export function tabBar(main, ...actions) {
  const bar = pageBar(main, ...actions);
  bar.classList.add('lined');
  return bar;
}

export function pageHead(view, text, ...actions) {
  return h('div', { class: 'view-head' }, moduleTile(view, 'large'), h('div', { class: 'list-main' }, h('div', { class: 'view-head-title', 'aria-hidden': 'true' }, moduleOf(view).label), h('p', {}, text)), actions.length ? h('div', { class: 'page-actions' }, actions) : null);
}
