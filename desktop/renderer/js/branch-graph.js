import { h, icon } from './dom.js';
import { plural, timeAgo } from './format.js';
import { popover } from './ui.js';

const NODE_W = 184;
const NODE_H = 86;
const H_GAP = 18;
const V_GAP = 58;
const PAD = 28;
const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5];
const SVG = 'http://www.w3.org/2000/svg';

export const KINDS = {
  main: { label: 'Main branch', detail: 'Production (default) branch', role: 'default branch' },
  stable: { label: 'Stable branch', detail: 'Integration / development', role: 'integration' },
  feature: { label: 'Feature branch', detail: 'Feature development', role: 'feature' },
  release: { label: 'Release branch', detail: 'Release preparation', role: 'pre-release' },
  hotfix: { label: 'Hotfix / fix branch', detail: 'Urgent or small fix', role: 'fix' },
  other: { label: 'Other branch', detail: 'Any other name', role: 'branch' },
};

export function kindOf(node) {
  if (node.isDefault) return 'main';
  const name = (node.short ?? node.name).toLowerCase();
  if (['develop', 'development', 'dev', 'staging', 'stable', 'integration'].includes(name)) return 'stable';
  if (/^(feature|feat|features)\//.test(name)) return 'feature';
  if (/^(release|releases|rel)\//.test(name)) return 'release';
  if (/^(hotfix|hotfixes|fix|fixes|bugfix|bug)\//.test(name)) return 'hotfix';
  if (['main', 'master', 'trunk'].includes(name)) return 'main';
  return 'other';
}

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function role(kind) {
  return KINDS[kind].role;
}

function syncText(node) {
  if (node.gone) return 'upstream gone';
  return [node.ahead ? `↑${node.ahead}` : null, node.behind ? `↓${node.behind}` : null].filter(Boolean).join(' ') || 'synced';
}

function metaOf(node) {
  return [node.aheadOfParent ? `+${node.aheadOfParent}` : null, node.trackedBy?.length ? `→ ${node.trackedBy.join(', ')}` : null, node.upstream ? syncText(node) : null, timeAgo(node.date)].filter(Boolean);
}

function nodeBadge(node) {
  if (node.current) return h('span', { class: 'graph-current' }, 'current');
  if (node.isNew) return h('span', { class: 'graph-current new', title: 'Appeared on the remote since the app last fetched' }, 'new');
  return null;
}

function nodeHead(node) {
  const stack = node.stackParent ? h('span', { class: 'graph-stack', title: `Stacked on ${node.stackParent}: Restack keeps it on top` }, 'stack') : null;
  return h('div', { class: 'graph-node-head' }, h('span', { class: 'graph-node-name' }, node.short ?? node.name), nodeBadge(node), stack);
}

export class BranchGraph {
  #nodes;
  #byName;
  #collapsed;
  #query;
  #onOpen;
  #onSwitch;
  #onBranchFrom;
  #moreItems;
  #onToggle;
  #zoom;
  #onZoom;
  #viewport = null;
  #stage = null;

  #auto;
  #legendShown;

  constructor({ nodes, collapsed, query, zoom = null, legend = true, onOpen, onSwitch, onBranchFrom = null, moreItems = null, onToggle, onZoom }) {
    this.#legendShown = legend;
    this.#nodes = nodes;
    this.#byName = new Map(nodes.map((node) => [node.name, node]));
    this.#collapsed = collapsed;
    this.#query = query;
    this.#auto = !zoom;
    this.#zoom = zoom || 1;
    this.#onOpen = onOpen;
    this.#onSwitch = onSwitch;
    this.#onBranchFrom = onBranchFrom;
    this.#moreItems = moreItems;
    this.#onToggle = onToggle;
    this.#onZoom = onZoom;
  }

  render() {
    const layout = this.#layout();
    this.#stage = h('div', { class: 'graph-stage' });
    this.#stage.style.width = `${layout.width}px`;
    this.#stage.style.height = `${layout.height}px`;
    const lines = svg('svg', { class: 'graph-lines', width: layout.width, height: layout.height, viewBox: `0 0 ${layout.width} ${layout.height}` });
    for (const edge of layout.edges) lines.append(this.#edge(edge));
    this.#stage.append(lines, ...layout.placed.map((item) => this.#box(item)));
    const sizer = h('div', { class: 'graph-sizer' }, this.#stage);
    this.#viewport = h('div', { class: 'graph-viewport' }, sizer);
    this.#applyZoom(sizer, layout);
    this.#enablePan(this.#viewport);
    this.#viewport.addEventListener(
      'wheel',
      (event) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        this.#step(event.deltaY < 0 ? 1 : -1, sizer, layout);
      },
      { passive: false },
    );
    const controls = h(
      'div',
      { class: 'graph-controls' },
      h('button', { type: 'button', title: 'Zoom out (⌘ scroll)', onClick: () => this.#step(-1, sizer, layout) }, '−'),
      h('button', { type: 'button', class: 'graph-zoom-label', title: 'Actual size', onClick: () => this.#set(1, sizer, layout) }, `${Math.round(this.#zoom * 100)}%`),
      h('button', { type: 'button', title: 'Zoom in (⌘ scroll)', onClick: () => this.#step(1, sizer, layout) }, '+'),
      h('button', { type: 'button', title: 'Fit the whole tree', onClick: () => this.#fit(sizer, layout) }, icon('fit')),
    );
    const canvas = h('div', { class: 'graph-canvas' }, this.#viewport, controls);
    requestAnimationFrame(() => {
      if (this.#auto && this.#viewport?.isConnected) {
        const box = this.#viewport.getBoundingClientRect();
        this.#zoom = Math.max(0.8, Math.min(1, (box.width - 16) / layout.width));
        this.#applyZoom(sizer, layout);
      }
      this.#reveal(layout);
    });
    return h('div', { class: 'graph-layout' }, canvas, this.#legendShown ? this.#legend() : null);
  }

  #visibleChildren(node) {
    if (this.#collapsed.has(node.name) && !this.#query) return [];
    return node.children
      .map((name) => this.#byName.get(name))
      .filter(Boolean)
      .sort((a, b) => b.current - a.current || this.#rank(a) - this.#rank(b) || a.name.localeCompare(b.name));
  }

  #rank(node) {
    return { main: 0, stable: 1, release: 2, hotfix: 3, feature: 4, other: 5 }[kindOf(node)];
  }

  #layout() {
    const roots = this.#nodes.filter((node) => !node.parent || !this.#byName.has(node.parent)).sort((a, b) => b.isDefault - a.isDefault || this.#rank(a) - this.#rank(b) || b.date - a.date);
    const widths = new Map();
    const measure = (node) => {
      const children = this.#visibleChildren(node);
      const span = children.reduce((sum, child, index) => sum + measure(child) + (index ? H_GAP : 0), 0);
      const width = Math.max(NODE_W, span);
      widths.set(node.name, width);
      return width;
    };
    const placed = [];
    const edges = [];
    let depthMax = 0;
    const place = (node, left, depth) => {
      depthMax = Math.max(depthMax, depth);
      const width = widths.get(node.name);
      const children = this.#visibleChildren(node);
      const top = PAD + depth * (NODE_H + V_GAP);
      let x;
      if (children.length) {
        const span = children.reduce((sum, child, index) => sum + widths.get(child.name) + (index ? H_GAP : 0), 0);
        let cursor = left + (width - span) / 2;
        const centers = [];
        for (const child of children) {
          const childCenter = place(child, cursor, depth + 1);
          centers.push({ child, center: childCenter });
          cursor += widths.get(child.name) + H_GAP;
        }
        x = (centers[0].center + centers.at(-1).center) / 2 - NODE_W / 2;
        for (const { child, center } of centers) {
          edges.push({ from: { x: x + NODE_W / 2, y: top + NODE_H }, to: { x: center, y: top + NODE_H + V_GAP }, inferred: child.parentSource === 'history', faded: this.#faded(child) && this.#faded(node) });
        }
      } else {
        x = left + (width - NODE_W) / 2;
      }
      placed.push({ node, x, y: top, hidden: node.children.length - children.length });
      return x + NODE_W / 2;
    };
    let cursor = PAD;
    for (const root of roots) {
      measure(root);
      place(root, cursor, 0);
      cursor += widths.get(root.name) + H_GAP * 2;
    }
    return { placed, edges, width: Math.max(cursor - H_GAP * 2 + PAD, NODE_W + PAD * 2), height: PAD * 2 + (depthMax + 1) * NODE_H + depthMax * V_GAP };
  }

  #faded(node) {
    return Boolean(this.#query) && !node.name.toLowerCase().includes(this.#query);
  }

  #edge({ from, to, inferred, faded }) {
    const mid = from.y + V_GAP / 2;
    const radius = Math.min(8, Math.abs(to.x - from.x) / 2);
    const dir = to.x > from.x ? 1 : -1;
    const d =
      Math.abs(to.x - from.x) < 1
        ? `M ${from.x} ${from.y} V ${to.y}`
        : `M ${from.x} ${from.y} V ${mid - radius} Q ${from.x} ${mid} ${from.x + dir * radius} ${mid} H ${to.x - dir * radius} Q ${to.x} ${mid} ${to.x} ${mid + radius} V ${to.y}`;
    return svg('path', { d, class: `graph-edge${inferred ? ' inferred' : ''}${faded ? ' faded' : ''}` });
  }

  #menu(anchor, node) {
    popover(anchor, (menu, close) => {
      const item = (iconName, label, run) => h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), run()) }, icon(iconName), h('span', { class: 'grow' }, label));
      menu.classList.add('graph-menu');
      menu.append(
        h(
          'div',
          { class: 'popover-list' },
          h('div', { class: 'popover-label branch-name' }, node.name),
          item('info', 'Details', () => this.#onOpen(node.name)),
          node.current ? null : item(node.remote ? 'fetch' : 'branch', node.remote ? 'Check out' : 'Switch to this branch', () => this.#onSwitch(node.name)),
          this.#onBranchFrom ? item('plus', 'New branch from here…', () => this.#onBranchFrom(node.name)) : null,
          (this.#moreItems?.(node) ?? []).map((entry) => {
            const entryButton = item(entry.icon, entry.label, entry.run);
            if (entry.danger) entryButton.classList.add('danger');
            return entryButton;
          }),
        ),
      );
    });
  }

  #box({ node, x, y, hidden }) {
    const kind = kindOf(node);
    const meta = metaOf(node);
    const box = h(
      'div',
      {
        class: `graph-node kind-${kind}${node.current ? ' current' : ''}${this.#faded(node) ? ' faded' : ''}${this.#query && !this.#faded(node) ? ' match' : ''}`,
        dataset: { branch: node.name },
        tabindex: '0',
        role: 'button',
        title: `${node.name}\n${node.subject}\n\nClick for details · double-click to ${node.remote ? 'check out' : 'switch'} · right-click for more`,
        onClick: () => this.#onOpen(node.name),
        onContextmenu: (event) => {
          event.preventDefault();
          this.#menu(event.currentTarget, node);
        },
        onDblclick: (event) => {
          event.preventDefault();
          if (!node.current) this.#onSwitch(node.name);
        },
        onKeydown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            this.#onOpen(node.name);
          }
        },
      },
      nodeHead(node),
      h('div', { class: 'graph-node-role' }, node.remote ? `(${role(kind)} · ${node.remote})` : `(${role(kind)})`),
      h('div', { class: 'graph-node-meta' }, meta.join(' · ')),
      this.#onBranchFrom
        ? h(
            'button',
            {
              type: 'button',
              class: 'graph-branch-from',
              title: `New branch from ${node.name}`,
              onClick: (event) => {
                event.stopPropagation();
                this.#onBranchFrom(node.name);
              },
              onDblclick: (event) => event.stopPropagation(),
            },
            icon('plus'),
          )
        : null,
      node.children.length
        ? h(
            'button',
            {
              type: 'button',
              class: 'graph-toggle',
              title: hidden ? `Show ${plural(node.children.length, 'child branch', 'child branches')}` : 'Hide child branches',
              onClick: (event) => {
                event.stopPropagation();
                this.#onToggle(node.name);
              },
              onDblclick: (event) => event.stopPropagation(),
            },
            hidden ? `+${hidden}` : '−',
          )
        : null,
    );
    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
    box.style.width = `${NODE_W}px`;
    box.style.height = `${NODE_H}px`;
    return box;
  }

  #legend() {
    const item = (mark, label, title) => h('span', { class: 'legend-item', title }, mark, label);
    return h(
      'div',
      { class: 'graph-legend' },
      Object.entries(KINDS).map(([kind, entry]) => item(h('span', { class: `legend-swatch kind-${kind}` }), entry.label.replace(/ branch$/, ''), entry.detail)),
      h('span', { class: 'legend-sep' }),
      item(h('span', { class: 'legend-edge' }), 'recorded', 'Created from: recorded by Git (remote branches: as for their local branch)'),
      item(h('span', { class: 'legend-edge dashed' }), 'inferred', 'Created from: inferred from history'),
    );
  }

  #applyZoom(sizer, layout) {
    this.#stage.style.transform = `scale(${this.#zoom})`;
    sizer.style.width = `${layout.width * this.#zoom}px`;
    sizer.style.height = `${layout.height * this.#zoom}px`;
    const label = sizer.closest('.graph-canvas')?.querySelector('.graph-zoom-label');
    if (label) label.textContent = `${Math.round(this.#zoom * 100)}%`;
  }

  #set(zoom, sizer, layout) {
    this.#auto = false;
    this.#zoom = Math.min(ZOOMS.at(-1), Math.max(0.3, zoom));
    this.#applyZoom(sizer, layout);
    this.#onZoom?.(this.#zoom);
  }

  #step(direction, sizer, layout) {
    const next = direction > 0 ? ZOOMS.find((zoom) => zoom > this.#zoom + 0.001) : ZOOMS.findLast((zoom) => zoom < this.#zoom - 0.001);
    if (next) this.#set(next, sizer, layout);
  }

  #fit(sizer, layout) {
    const box = this.#viewport.getBoundingClientRect();
    this.#set(Math.min(1, (box.width - 8) / layout.width, (box.height - 8) / layout.height), sizer, layout);
  }

  #reveal(layout) {
    if (!this.#viewport?.isConnected) return;
    const target = layout.placed.find((item) => (this.#query ? !this.#faded(item.node) : item.node.current)) ?? layout.placed.find((item) => item.node.isDefault);
    if (!target) return;
    const box = this.#viewport.getBoundingClientRect();
    const left = (target.x + NODE_W / 2) * this.#zoom - box.width / 2;
    const top = this.#query ? target.y * this.#zoom - 40 : 0;
    this.#viewport.scrollTo({ left: Math.max(0, left), top: Math.max(0, top) });
  }

  #enablePan(viewport) {
    let start = null;
    viewport.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target.closest('.graph-node, button')) return;
      start = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
      viewport.setPointerCapture(event.pointerId);
      viewport.classList.add('panning');
    });
    viewport.addEventListener('pointermove', (event) => {
      if (!start) return;
      viewport.scrollLeft = start.left - (event.clientX - start.x);
      viewport.scrollTop = start.top - (event.clientY - start.y);
    });
    const stop = (event) => {
      if (!start) return;
      start = null;
      if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
      viewport.classList.remove('panning');
    };
    viewport.addEventListener('pointerup', stop);
    viewport.addEventListener('pointercancel', stop);
  }
}
