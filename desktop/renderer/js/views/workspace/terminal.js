import { button, h, icon, replace } from '../../dom.js';
import { call } from '../../api.js';
import { confirm } from '../../ui.js';
import { attempt, ws } from '../../workspace/api.js';
import { field, form, text } from '../../workspace/forms.js';
import { TerminalPane } from '../../workspace/terminal-pane.js';
import { draw, empty, executionPill, iconButton, menu, pill, uptime } from '../../workspace/widgets.js';
import { WorkspaceView } from '../../workspace/view.js';

const leaf = (id) => ({ id });
const leaves = (node) => (node.id ? [node.id] : node.children.flatMap(leaves));

function without(node, id) {
  if (node.id) return node.id === id ? null : node;
  const children = node.children.map((child) => without(child, id)).filter(Boolean);
  if (!children.length) return null;
  return children.length === 1 ? children[0] : { ...node, children };
}

function split(node, id, added, direction) {
  if (node.id) return node.id === id ? { direction, ratio: 0.5, children: [node, leaf(added)] } : node;
  return { ...node, children: node.children.map((child) => split(child, id, added, direction)) };
}

function valid(node, known) {
  if (!node || typeof node !== 'object') return null;
  if (typeof node.id === 'string') return known.has(node.id) ? leaf(node.id) : null;
  if (!Array.isArray(node.children) || !['row', 'column'].includes(node.direction)) return null;
  const children = node.children.map((child) => valid(child, known)).filter(Boolean);
  if (children.length < 2) return children[0] ?? null;
  return { direction: node.direction, ratio: Math.min(0.9, Math.max(0.1, Number(node.ratio) || 0.5)), children: children.slice(0, 2) };
}

function sessionPill(session) {
  if (session.status !== 'active') return pill('exited', 'Ended');
  if (session.busy) return pill('running', `${session.foreground} is running`);
  return pill('available', session.foreground ? 'Ready for a command' : 'Open');
}

function tabTone(session, busy) {
  if (session.status !== 'active') return 'off';
  return busy ? 'busy' : 'ready';
}

function tabTitle(session, busy) {
  if (session.status !== 'active') return 'Ended';
  return busy ? 'A command is running' : 'Ready for a command';
}

export function shortcutOf(event) {
  const key = { ' ': 'Space' }[event.key] ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  return [event.ctrlKey ? 'Ctrl' : null, event.metaKey ? 'Cmd' : null, event.altKey ? 'Alt' : null, event.shiftKey ? 'Shift' : null, key].filter(Boolean).join('+');
}

export class TerminalView extends WorkspaceView {
  name = 'terminal';
  #panes = new Map();
  #tabs = null;
  #active = null;
  #focused = null;
  #bar;
  #stage;
  #status;
  #drawn = null;
  #settings = null;
  #wanted = null;
  #saveTimer = null;

  title() {
    return 'Terminal';
  }

  async open(sessionId) {
    this.#wanted = sessionId;
    if (this.mounted) {
      await this.store.refresh();
      this.update();
    }
  }

  reset() {
    this.#disposePanes();
    this.#tabs = null;
    this.#active = null;
    this.#focused = null;
  }

  pane(id) {
    return this.#panes.get(id);
  }

  mount() {
    this.#bar = h('div', { class: 'ws-term-bar' });
    this.#stage = h('div', { class: 'ws-term-stage' });
    this.#drawn = null;
    this.#status = h('div', { class: 'ws-term-status' });
    this.root.append(this.#bar, this.#stage, this.#status);
  }

  unmounted() {
    this.#disposePanes();
  }

  async render(container) {
    if (!this.#tabs) {
      if (!this.store.loaded) await this.store.refresh();
      const saved = await ws('terminals.layout').catch(() => null);
      const known = new Set(this.data.terminals.map((session) => session.id));
      this.#tabs = (Array.isArray(saved) ? saved : []).map((tab) => ({ tree: valid(tab?.tree, known) })).filter((tab) => tab.tree);
    }
    await super.render(container);
  }

  update() {
    if (!this.#tabs) return;
    const { terminals, settings } = this.data;
    const known = new Set(terminals.map((session) => session.id));
    this.#tabs = this.#tabs.map((tab) => ({ tree: valid(tab.tree, known) })).filter((tab) => tab.tree);
    const shown = new Set(this.#tabs.flatMap((tab) => leaves(tab.tree)));
    for (const session of terminals) if (!shown.has(session.id) && (!session.executionId || session.id === this.#wanted)) this.#tabs.push({ tree: leaf(session.id) });
    if (this.#wanted && known.has(this.#wanted)) {
      this.#focused = this.#wanted;
      this.#wanted = null;
    }
    const owner = this.#tabs.findIndex((tab) => leaves(tab.tree).includes(this.#focused));
    if (owner === -1) {
      this.#active = Math.min(this.#active ?? 0, Math.max(0, this.#tabs.length - 1));
      this.#focused = this.#tabs[this.#active] ? leaves(this.#tabs[this.#active].tree)[0] : null;
    } else this.#active = owner;
    if (JSON.stringify(settings.terminal) !== this.#settings) {
      this.#settings = JSON.stringify(settings.terminal);
      for (const pane of this.#panes.values()) pane.configure(settings.terminal);
    }
    this.#drawBar();
    this.#drawStage();
    this.#drawStatus();
  }

  #drawStatus() {
    const session = this.#session(this.#focused);
    this.#status.hidden = !session;
    if (!session) return;
    const execution = session.executionId ? this.store.execution(session.executionId) : null;
    const ports = execution ? this.store.configuration(execution.configurationId)?.expectedPorts ?? [] : [];
    const project = this.store.project(session.projectId);
    const { pid, status, busy, foreground, workingDirectory, createdAt } = session;
    draw(this.#status, [session.id, pid, status, busy, foreground, workingDirectory, execution?.state, execution?.readiness, ports, project?.name], () => [
      execution ? executionPill(execution) : sessionPill(session),
      pid ? h('span', { class: 'tabular' }, `PID: ${pid}`) : null,
      ports.length ? h('span', { class: 'tabular' }, `${ports.length === 1 ? 'Port' : 'Ports'}: ${ports.join(', ')}`) : null,
      createdAt ? h('span', {}, 'Open for ', uptime(createdAt)) : null,
      h('span', { class: 'grow' }),
      project ? h('span', {}, project.name) : null,
      h('span', { class: 'ellipsis', title: workingDirectory }, workingDirectory),
    ]);
  }

  #session(id) {
    return this.data.terminals.find((session) => session.id === id);
  }

  #drawBar() {
    const tabs = this.#tabs.map((tab) => leaves(tab.tree).map((id) => this.#session(id)));
    draw(this.#bar, [tabs.map((sessions) => sessions.map(({ id, name, status, busy, foreground, projectId }) => [id, name, status, busy, foreground, projectId])), this.#active, this.data.projects.map((project) => [project.id, project.name])], () => [
      h('div', { class: 'ws-term-tabs', role: 'tablist', 'aria-label': 'Terminals' }, tabs.map((sessions, index) => this.#tab(sessions, index))),
      iconButton('plus', 'New terminal', () => this.#create(), { kind: 'ghost' }),
      this.#shellButton(),
      h('span', { class: 'grow' }),
      iconButton('splitRight', 'Split to the right', () => this.#split('row'), { kind: 'ghost', disabled: !this.#focused, label: 'Split' }),
      iconButton('splitDown', 'Split below', () => this.#split('column'), { kind: 'ghost', disabled: !this.#focused }),
      iconButton('search', 'Find in terminal', () => this.#panes.get(this.#focused)?.openFind(), { kind: 'ghost', disabled: !this.#focused }),
      iconButton('trash', 'Clear terminal', () => this.#panes.get(this.#focused)?.clear(), { kind: 'ghost', disabled: !this.#focused }),
      iconButton('copy', 'Copy the selection', () => {
        const text = this.#panes.get(this.#focused)?.selection();
        if (text) void window.gitWorkflow.invoke('clipboard.writeText', { text: text });
      }, { kind: 'ghost', disabled: !this.#focused }),
      iconButton('paste', 'Paste', async () => {
        const pane = this.#panes.get(this.#focused);
        const text = await call('clipboard.readText').catch(() => '');
        if (pane && text) pane.paste(text);
        pane?.focus();
      }, { kind: 'ghost', disabled: !this.#focused }),
    ]);
  }

  #tab(sessions, index) {
    const [first] = sessions;
    const project = this.store.project(first.projectId);
    const label = sessions.length > 1 ? `${first.name} and ${sessions.length - 1} more` : first.name;
    const busy = sessions.some((session) => session.busy);
    const node = h('div', { class: `ws-term-tab ${index === this.#active ? 'active' : ''}` }, h('button', { type: 'button', role: 'tab', 'aria-selected': String(index === this.#active), title: [project?.name, first.workingDirectory].filter(Boolean).join('\n'), dataset: { focus: `terminal-${first.id}` }, onClick: () => this.#focus(first.id), onDblclick: () => this.#rename(first), onContextmenu: (event) => {
      event.preventDefault();
      menu(node, [{ label: 'Rename…', icon: 'edit', run: () => this.#rename(first) }, { label: 'Show its log', icon: 'log', run: () => this.app.openLogs({ kind: 'terminal', id: first.id, name: first.name }) }, { label: 'Close', icon: 'close', run: () => this.#close(sessions.map((session) => session.id)) }]);
    } }, h('span', { class: `tab-icon ${tabTone(first, busy)}`, title: tabTitle(first, busy) }, icon(first.executionId ? 'circlePlay' : 'terminal')), h('span', { class: 'ellipsis' }, label), project ? h('span', { class: 'ws-term-project ellipsis' }, project.name) : null, first.status === 'exited' ? h('span', { class: 'ws-sub' }, 'ended') : null), iconButton('close', `Close ${label}`, () => this.#close(sessions.map((session) => session.id)), { kind: 'ghost' }));
    return node;
  }

  #shellButton() {
    const node = iconButton('chevron', 'Choose a project or shell', async () => {
      const { ok, value } = await attempt(() => ws('terminals.shells'));
      if (!ok) return;
      menu(node, [...this.data.projects.filter((project) => project.availabilityStatus === 'available').map((project) => ({ label: `In ${project.name}`, icon: 'folder', run: () => this.#create({ projectId: project.id }) })), '-', ...value.shells.map((shell) => ({ label: shell.name ?? shell.path ?? shell, icon: 'terminal', run: () => this.#create({ shell: shell.path ?? shell }) }))]);
    }, { kind: 'ghost' });
    return node;
  }

  #drawStage() {
    const tab = this.#tabs[this.#active];
    if (!tab) {
      this.#drawn = null;
      this.#disposePanes();
      void this.#drawEmpty();
      return;
    }
    const layout = JSON.stringify(tab.tree);
    if (this.#drawn === layout) {
      this.#markFocus();
      return;
    }
    this.#drawn = layout;
    const wanted = new Set(leaves(tab.tree));
    for (const [id, pane] of this.#panes) {
      if (wanted.has(id)) continue;
      pane.dispose();
      this.#panes.delete(id);
    }
    const fresh = [];
    const build = (node) => {
      if (node.id) {
        if (!this.#panes.has(node.id)) {
          const pane = new TerminalPane(node.id, { settings: this.data.settings.terminal, onFocus: () => this.#focusChanged(node.id), onKey: (event) => this.#shortcut(event) });
          this.#panes.set(node.id, pane);
          fresh.push(pane);
        }
        return h('div', { class: 'ws-term-cell', dataset: { session: node.id } }, this.#panes.get(node.id).node);
      }
      const [first, second] = node.children.map(build);
      const box = h('div', { class: `ws-term-split ${node.direction}` }, first, this.#divider(node, () => [first, second]), second);
      first.style.flexGrow = String(node.ratio);
      second.style.flexGrow = String(1 - node.ratio);
      return box;
    };
    replace(this.#stage, build(tab.tree));
    for (const pane of fresh) void pane.open();
    this.#markFocus();
    this.#panes.get(this.#focused)?.focus();
    this.#save();
  }

  async #drawEmpty() {
    const previous = await ws('terminals.previous').catch(() => []);
    if (this.#tabs.length || !this.mounted) return;
    replace(this.#stage, empty('terminal', 'No terminal open', 'Open one in your home folder, or in a project.', button('New terminal', { kind: 'primary', iconName: 'plus', onClick: () => this.#create() }), previous.length ? button(`Open the ${previous.length} previous again`, { onClick: () => this.#reopen(previous) }) : null));
  }

  #divider(node, cells) {
    const move = (delta, size) => {
      node.ratio = Math.min(0.9, Math.max(0.1, node.ratio + delta / size));
      const [first, second] = cells();
      first.style.flexGrow = String(node.ratio);
      second.style.flexGrow = String(1 - node.ratio);
    };
    const row = node.direction === 'row';
    const divider = h('div', { class: 'ws-term-divider', role: 'separator', tabindex: '0', 'aria-label': 'Resize', 'aria-orientation': row ? 'vertical' : 'horizontal', onKeydown: (event) => {
      const delta = { ArrowLeft: -20, ArrowUp: -20, ArrowRight: 20, ArrowDown: 20 }[event.key];
      if (!delta) return;
      event.preventDefault();
      move(delta, row ? divider.parentElement.clientWidth : divider.parentElement.clientHeight);
      this.#remember();
    }, onPointerdown: (event) => {
      divider.setPointerCapture(event.pointerId);
      let last = row ? event.clientX : event.clientY;
      const drag = (moved) => {
        const now = row ? moved.clientX : moved.clientY;
        move(now - last, row ? divider.parentElement.clientWidth : divider.parentElement.clientHeight);
        last = now;
      };
      divider.addEventListener('pointermove', drag);
      divider.addEventListener('pointerup', () => {
        divider.removeEventListener('pointermove', drag);
        this.#remember();
      }, { once: true });
    } });
    return divider;
  }

  #remember() {
    this.#drawn = JSON.stringify(this.#tabs[this.#active].tree);
    this.#save();
  }

  #focusChanged(id) {
    if (this.#focused === id) return;
    this.#focused = id;
    this.#markFocus();
    this.#drawStatus();
  }

  #markFocus() {
    for (const cell of this.#stage.querySelectorAll('.ws-term-cell')) cell.classList.toggle('focused', cell.dataset.session === this.#focused);
  }

  #focus(id) {
    this.#focused = id;
    this.update();
    this.#panes.get(id)?.focus();
  }

  async #create(options = {}) {
    const { ok, value } = await attempt(() => ws('terminals.create', options));
    if (ok) await this.open(value.id);
  }

  async #split(direction) {
    const id = this.#focused;
    const session = this.#session(id);
    if (!session) return;
    const { ok, value } = await attempt(() => ws('terminals.create', { projectId: session.projectId, cwd: session.workingDirectory }));
    if (!ok) return;
    const tab = this.#tabs[this.#active];
    tab.tree = split(tab.tree, id, value.id, direction);
    this.#focused = value.id;
    await this.store.refresh();
  }

  async #reopen(previous) {
    for (const session of previous.filter((entry) => entry.kind === 'shell')) await attempt(() => ws('terminals.create', { projectId: this.store.project(session.projectId) ? session.projectId : null, cwd: session.workingDirectory, name: session.name }));
    await attempt(() => ws('terminals.forgetPrevious'));
    await this.store.refresh();
  }

  async #close(ids) {
    const sessions = ids.map((id) => this.#session(id)).filter(Boolean);
    const busy = sessions.filter((session) => session.busy && !session.executionId);
    if (busy.length && this.data.settings.general.confirmCloseTerminal) {
      const ok = await confirm({ title: 'Close the terminal?', description: `${busy.map((session) => session.foreground).join(', ')} is still running and is ended.`, confirmLabel: 'Close', danger: true });
      if (!ok) return;
    }
    for (const session of sessions) {
      const { ok, value } = await attempt(() => ws('terminals.close', { id: session.id }));
      if (ok && (value.detached || value.closed)) this.#drop(session.id);
    }
    await this.store.refresh();
    this.update();
  }

  #drop(id) {
    this.#tabs = this.#tabs.map((tab) => ({ tree: without(tab.tree, id) })).filter((tab) => tab.tree);
    this.#panes.get(id)?.dispose({ detach: false });
    this.#panes.delete(id);
    this.#save();
  }

  async #rename(session) {
    const name = text(session.name);
    await form({ title: 'Rename terminal', size: null, confirmLabel: 'Rename', body: field('Name', name), submit: () => ws('terminals.rename', { id: session.id, name: name.value.trim() }) });
    await this.store.refresh();
  }

  #shortcut(event) {
    const { shortcuts } = this.data.settings.terminal;
    const pressed = shortcutOf(event);
    const action = Object.keys(shortcuts).find((key) => shortcuts[key] === pressed);
    if (!action) return false;
    const step = (delta) => {
      const next = (this.#active + delta + this.#tabs.length) % this.#tabs.length;
      this.#focus(leaves(this.#tabs[next].tree)[0]);
    };
    const run = { newSession: () => this.#create(), closeSession: () => this.#close([this.#focused]), splitRight: () => this.#split('row'), splitDown: () => this.#split('column'), find: () => this.#panes.get(this.#focused)?.openFind(), nextSession: () => step(1), previousSession: () => step(-1) }[action];
    event.preventDefault();
    event.stopPropagation();
    void run();
    return true;
  }

  #save() {
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => void ws('terminals.saveLayout', { layout: this.#tabs.map(({ tree }) => ({ tree })) }).catch(() => {}), 400);
  }

  #disposePanes() {
    for (const pane of this.#panes.values()) pane.dispose();
    this.#panes.clear();
    this.#drawn = null;
  }
}

