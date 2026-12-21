import { h, icon, replace, statusMark, whileBusy } from '../dom.js';
import { closePopover, pointAnchor, popover } from '../ui.js';

const STATES = {
  running: ['green', 'Running', 'circlePlay'],
  ready: ['green', 'Ready', 'circleCheck'],
  healthy: ['green', 'Healthy', 'circleCheck'],
  available: ['green', 'Available', 'circleCheck'],
  completed: ['green', 'Completed', 'circleCheck'],
  succeeded: ['green', 'Succeeded', 'circleCheck'],
  starting: ['accent', 'Starting', 'loader'],
  started: ['accent', 'Started', 'loader'],
  waiting: ['accent', 'Waiting', 'clock'],
  connecting: ['accent', 'Connecting', 'loader'],
  stopping: ['amber', 'Stopping', 'loader'],
  partial: ['amber', 'Partially running', 'circleDot'],
  paused: ['amber', 'Paused', 'circlePause'],
  warning: ['amber', 'Warning', 'alert'],
  timeout: ['amber', 'Not ready in time', 'alert'],
  restarting: ['amber', 'Restarting', 'loader'],
  blocked: ['amber', 'Blocked', 'circleOff'],
  cancelled: ['', 'Cancelled', 'circleOff'],
  unhealthy: ['red', 'Unhealthy', 'alert'],
  failed: ['red', 'Failed', 'circleX'],
  dead: ['red', 'Dead', 'circleX'],
  missing: ['red', 'Folder missing', 'circleX'],
  denied: ['red', 'No access', 'lock'],
  unavailable: ['red', 'Unavailable', 'circleOff'],
  unknown: ['', 'Unknown', 'circleHelp'],
  idle: ['', 'Not started', 'circle'],
  'not-running': ['', 'Not running', 'circle'],
  'not-created': ['', 'Not created', 'circle'],
  created: ['', 'Created', 'circle'],
  stopped: ['', 'Stopped', 'circleStop'],
  exited: ['', 'Exited', 'circleStop'],
};

const READINESS = { timeout: 'timeout', unhealthy: 'unhealthy' };

export function pill(state, label = null) {
  const [tone, text, iconName] = STATES[state] ?? ['', state, 'circleHelp'];
  const node = statusMark(tone, iconName, label ?? text, { moving: iconName === 'loader' });
  node.classList.add('pill');
  return node;
}

export function executionPill(execution) {
  if (execution.state === 'running' && READINESS[execution.readiness]) return pill(READINESS[execution.readiness]);
  return pill(execution.state, execution.state === 'exited' ? 'Finished' : null);
}

export function bytes(value) {
  if (value === null || value === undefined) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export const percent = (value) => (value === null || value === undefined ? '—' : `${value.toFixed(value < 10 ? 1 : 0)}%`);

export function duration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const CLOCK = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const STAMP = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
export const clock = (at) => CLOCK.format(at);
export const stamp = (at) => (at ? STAMP.format(at) : '—');

export function uptime(since) {
  return h('span', { class: 'tabular', dataset: { since: String(since) } }, duration(Date.now() - since));
}

setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  for (const node of document.querySelectorAll('[data-since]')) node.textContent = duration(Date.now() - Number(node.dataset.since));
}, 1000);

export function iconButton(name, title, onClick, { kind = 'ghost', disabled = false, label = null } = {}) {
  const node = h('button', { type: 'button', class: `btn small ${label ? '' : 'icon'} ${kind}`, title, 'aria-label': title, disabled, dataset: { focus: title }, onClick: (event) => {
    event.stopPropagation();
    return whileBusy(node, onClick(event));
  } }, icon(name), label ? h('span', { class: 'btn-label' }, label) : null);
  return node;
}

export function onContextMenu(node, items) {
  node.addEventListener('contextmenu', (event) => {
    if (event.target.closest('input, textarea')) return;
    event.preventDefault();
    event.stopPropagation();
    menu(pointAnchor(event), items());
  });
  return node;
}

export function menuButton(title, items) {
  const node = iconButton('more', title, () => menu(node, items()), { kind: 'ghost' });
  return node;
}

export function menu(anchor, items) {
  popover(anchor, (box, close) =>
    box.append(
      h('div', { class: 'popover-list' }, items.filter(Boolean).map((item) => (item === '-' ? h('div', { class: 'popover-sep' }) : h('button', { type: 'button', class: `popover-item ${item.danger ? 'danger' : ''}`, disabled: item.disabled, title: item.title, onClick: () => {
        close();
        void item.run();
      } }, item.icon ? icon(item.icon) : null, h('span', { class: 'grow' }, item.label))))),
    ),
  );
}

export { closePopover };

export function empty(iconName, title, text, ...actions) {
  return h('div', { class: 'empty-state' }, icon(iconName), h('strong', {}, title), text ? h('span', {}, text) : null, actions.length ? h('div', { class: 'page-actions' }, actions) : null);
}

export function facts(rows) {
  return h('dl', { class: 'ws-facts' }, rows.filter(Boolean).flatMap(([label, value]) => [h('dt', {}, label), h('dd', { class: 'selectable' }, value ?? '—')]));
}

export const loading = (text = 'Loading…') => h('div', { class: 'empty-state small loading', role: 'status' }, icon('loader'), h('span', {}, text));

const sorts = new Map();
const compare = (a, b) => {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return typeof a === 'string' ? a.localeCompare(String(b), undefined, { numeric: true }) : a - b;
};

function sorted(rows, column, descending) {
  if (!column?.sort) return rows;
  const list = [...rows].sort((a, b) => compare(column.sort(a), column.sort(b)));
  return descending ? list.reverse() : list;
}

function grouped(rows, group) {
  const groups = new Map();
  for (const entry of rows) {
    const { key, title } = group(entry);
    if (!groups.has(key)) groups.set(key, [title, []]);
    groups.get(key)[1].push(entry);
  }
  return [...groups.entries()].sort(([a], [b]) => Number(a === '') - Number(b === '') || a.localeCompare(b)).map(([, value]) => value);
}

export function table(columns, rows, { id = null, empty: emptyText = 'Nothing here.', onRow = null, context = null, group = null } = {}) {
  if (!rows.length) return h('div', { class: 'ws-none boxed' }, emptyText);
  const body = h('tbody');
  const heads = columns.map((column, index) => h('th', { class: column.class, scope: 'col' }, column.sort && id ? h('button', { type: 'button', dataset: { focus: `sort-${index}` }, onClick: () => pick(index) }, column.label, icon('arrowUp')) : column.label));
  const row = (entry) => {
    const node = h('tr', { class: onRow ? 'clickable' : '', onClick: onRow ? (event) => !event.target.closest('button, a, input') && onRow(entry) : null }, columns.map((column) => h('td', { class: column.class }, column.cell(entry))));
    return context ? onContextMenu(node, () => context(entry)) : node;
  };
  const fill = () => {
    const { index, descending } = sorts.get(id) ?? {};
    heads.forEach((head, at) => {
      if (at === index) head.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
      else head.removeAttribute('aria-sort');
    });
    const ordered = sorted(rows, columns[index], descending);
    replace(body, group ? grouped(ordered, group).map(([title, entries]) => [h('tr', { class: 'group-row' }, h('td', { colspan: columns.length }, title)), entries.map(row)]) : ordered.map(row));
  };
  const pick = (index) => {
    const now = sorts.get(id);
    sorts.set(id, { index, descending: now?.index === index ? !now.descending : false });
    fill();
  };
  fill();
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', {}, h('tr', {}, heads)), body));
}

export function segmented(choices, current, onPick, label) {
  return h('div', { class: 'segmented', role: 'group', 'aria-label': label }, choices.map(([value, text, iconName]) => h('button', { type: 'button', 'aria-pressed': String(value === current), class: value === current ? 'active' : '', title: iconName ? text : null, 'aria-label': iconName ? text : null, dataset: { focus: `pick-${value}` }, onClick: () => onPick(value) }, iconName ? icon(iconName) : text)));
}

export function tabs(choices, current, onPick, label) {
  const move = (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = choices.findIndex(([value]) => value === current);
    onPick(choices[(index + step + choices.length) % choices.length][0]);
  };
  return h('div', { class: 'tabs', role: 'tablist', 'aria-label': label, onKeydown: move }, choices.map(([value, text, count]) => h('button', { type: 'button', role: 'tab', class: `tab ${value === current ? 'active' : ''}`, 'aria-selected': String(value === current), tabindex: value === current ? '0' : '-1', dataset: { focus: value === current ? 'tab-current' : `tab-${value}` }, onClick: () => onPick(value) }, text, count ? h('span', { class: 'badge' }, count) : null)));
}

export function searchInput(placeholder, onInput) {
  const input = h('input', { type: 'search', placeholder, 'aria-label': placeholder, spellcheck: 'false', autocomplete: 'off', onInput });
  return { input, node: h('label', { class: 'search-input' }, icon('search'), input) };
}

export function problem({ iconName = 'circleX', tone = 'red', title, where = null, text = null, detail = null, actions = [] }) {
  return h('div', { class: `problem ${tone}`, role: 'listitem' }, icon(iconName), h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, title, where ? h('span', { class: 'problem-where' }, where) : null), text ? h('span', { class: 'ws-sub' }, text) : null, detail ? h('details', { class: 'problem-detail' }, h('summary', {}, 'Technical detail'), h('pre', { class: 'ws-diagnostics selectable' }, detail)) : null), h('div', { class: 'page-actions' }, actions));
}

export function panel(title, iconName, action, ...body) {
  return h('section', { class: 'card ws-panel' }, h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, icon(iconName), title), action), h('div', { class: 'ws-panel-body' }, body));
}

export function draw(node, signature, build) {
  const key = typeof signature === 'string' ? signature : JSON.stringify(signature);
  if (node.dataset.signature === key) return false;
  const focused = node.contains(document.activeElement) ? document.activeElement : null;
  const matches = (entry) => entry.dataset.focus && entry.dataset.focus === focused?.dataset.focus;
  const index = focused ? [...node.querySelectorAll('[data-focus]')].filter(matches).indexOf(focused) : -1;
  const scrolls = [...node.querySelectorAll('[data-scroll]')].map((entry) => [entry.dataset.scroll, entry.scrollTop]);
  const { scrollTop } = node;
  replace(node, build());
  node.dataset.signature = key;
  node.scrollTop = scrollTop;
  for (const [name, top] of scrolls) {
    const entry = node.querySelector(`[data-scroll="${name}"]`);
    if (entry) entry.scrollTop = top;
  }
  if (index >= 0) [...node.querySelectorAll('[data-focus]')].filter(matches)[index]?.focus({ preventScroll: true });
  return true;
}

export function meter(label, value, detail) {
  const level = value >= 90 ? 'critical' : value >= 75 ? 'high' : 'normal';
  const words = { critical: 'Very high', high: 'High', normal: null }[level];
  return h('div', { class: `ws-meter ${level}` }, h('div', { class: 'ws-meter-head' }, h('span', {}, label), h('strong', { class: 'tabular' }, percent(value)), words ? h('span', { class: 'ws-meter-word' }, icon('alert'), words) : null), h('div', { class: 'ws-meter-track', role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(value ?? 0)) }, h('span', { style: `width:${Math.min(100, value ?? 0)}%` })), detail ? h('span', { class: 'ws-sub' }, detail) : null);
}

const SVG = 'http://www.w3.org/2000/svg';

export function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attributes)) if (value !== null && value !== undefined) node.setAttribute(key, String(value));
  node.append(...children.filter(Boolean));
  return node;
}

export function trend(title, samples, { max, format }) {
  const width = 520;
  const height = 120;
  const points = samples.filter((sample) => sample.value !== null);
  const latest = points.at(-1);
  const box = h('figure', { class: 'ws-trend' }, h('figcaption', {}, h('span', {}, title), h('strong', { class: 'tabular' }, latest ? format(latest.value) : '—')));
  if (points.length < 2) {
    box.append(h('div', { class: 'ws-none' }, 'Collecting measurements…'));
    return box;
  }
  const from = points[0].at;
  const span = Math.max(1, latest.at - from);
  const x = (sample) => ((sample.at - from) / span) * width;
  const y = (sample) => height - (Math.min(max, sample.value) / max) * (height - 6) - 2;
  const line = points.map((sample, index) => `${index ? 'L' : 'M'}${x(sample).toFixed(1)} ${y(sample).toFixed(1)}`).join('');
  const cursor = svg('line', { y1: 0, y2: height, class: 'ws-trend-cursor', visibility: 'hidden', 'vector-effect': 'non-scaling-stroke' });
  const chart = svg('svg', { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${title}, now ${format(latest.value)}` }, ...[0.25, 0.5, 0.75].map((part) => svg('line', { x1: 0, x2: width, y1: height * part, y2: height * part, class: 'ws-trend-grid', 'vector-effect': 'non-scaling-stroke' })), svg('path', { d: `${line}L${width} ${height}L0 ${height}Z`, class: 'ws-trend-area' }), svg('path', { d: line, class: 'ws-trend-line', 'vector-effect': 'non-scaling-stroke' }), cursor);
  const tip = h('div', { class: 'ws-trend-tip', hidden: true });
  const plot = h('div', { class: 'ws-trend-plot' }, chart, tip);
  plot.addEventListener('pointermove', (event) => {
    const rect = plot.getBoundingClientRect();
    const at = from + ((event.clientX - rect.left) / rect.width) * span;
    const nearest = points.reduce((best, sample) => (Math.abs(sample.at - at) < Math.abs(best.at - at) ? sample : best));
    cursor.setAttribute('x1', x(nearest));
    cursor.setAttribute('x2', x(nearest));
    cursor.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.textContent = `${clock(nearest.at)}  ${format(nearest.value)}`;
    tip.style.left = `${Math.min(88, Math.max(12, (x(nearest) / width) * 100))}%`;
  });
  plot.addEventListener('pointerleave', () => {
    tip.hidden = true;
    cursor.setAttribute('visibility', 'hidden');
  });
  box.append(plot, h('div', { class: 'ws-trend-axis' }, h('span', {}, clock(from)), h('span', {}, `scale 0 to ${format(max)}`), h('span', {}, clock(latest.at))));
  return box;
}

export function sparkline(samples, { label, format }) {
  const latest = samples.at(-1);
  const head = h('figcaption', {}, h('span', {}, label), h('strong', { class: 'tabular' }, latest ? format(latest.value) : '—'));
  if (samples.length < 2) return h('figure', { class: 'sparkline' }, head, h('div', { class: 'sparkline-wait' }, 'Collecting measurements…'));
  const top = Math.max(1, ...samples.map((sample) => sample.value)) * 1.15;
  const line = samples.map((sample, index) => `${index ? 'L' : 'M'}${((index / (samples.length - 1)) * 300).toFixed(1)} ${(60 - (sample.value / top) * 56).toFixed(1)}`).join('');
  return h('figure', { class: 'sparkline' }, head, svg('svg', { viewBox: '0 0 300 60', preserveAspectRatio: 'none', role: 'img', 'aria-label': `${label}, now ${format(latest.value)}` }, svg('path', { d: `${line}L300 60L0 60Z`, class: 'ws-trend-area' }), svg('path', { d: line, class: 'ws-trend-line', 'vector-effect': 'non-scaling-stroke' })));
}
