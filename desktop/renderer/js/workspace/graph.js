import { h } from '../dom.js';
import { iconTile } from '../modules.js';
import { pill, svg } from './widgets.js';

const WIDTH = 196;
const HEIGHT = 84;
const GAP_X = 56;
const GAP_Y = 18;
const TILES = { run: ['play', 'blue'], compose: ['container', 'sky'], container: ['container', 'sky'], command: ['terminal', 'purple'] };

export function dependencyGraph({ layers, edges, nodes }, status, { onPick, selected, detail = () => '' }) {
  const tallest = Math.max(1, ...layers.map((layer) => layer.length));
  const height = tallest * (HEIGHT + GAP_Y) + GAP_Y;
  const width = layers.length * WIDTH + Math.max(0, layers.length - 1) * GAP_X + 24;
  const at = new Map();
  layers.forEach((layer, column) => {
    const offset = (height - layer.length * (HEIGHT + GAP_Y) + GAP_Y) / 2;
    layer.forEach((id, index) => at.set(id, { x: 12 + column * (WIDTH + GAP_X), y: offset + index * (HEIGHT + GAP_Y) }));
  });
  const states = new Map(status.components.map((component) => [component.id, component]));
  const name = (id) => nodes.find((node) => node.id === id)?.name ?? id;
  const paths = edges.map(({ source, target, requirement }) => {
    const from = at.get(source);
    const to = at.get(target);
    const [x1, y1, x2, y2] = [from.x + WIDTH, from.y + HEIGHT / 2, to.x - 5, to.y + HEIGHT / 2];
    const middle = (x1 + x2) / 2;
    const lit = [source, target].includes(selected);
    return svg('path', { d: `M${x1} ${y1}C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`, class: `ws-edge ${requirement} ${lit ? 'lit' : ''}`, 'marker-end': 'url(#ws-arrow)' }, svgTitle(`${name(target)} starts after ${name(source)} ${requirement === 'ready' ? 'is ready' : requirement === 'completed' ? 'has finished' : 'has started'}`));
  });
  const marker = svg('marker', { id: 'ws-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 10, markerHeight: 10, markerUnits: 'userSpaceOnUse', orient: 'auto' }, svg('path', { d: 'M0 0 8 4 0 8Z', class: 'ws-arrow' }));
  const canvas = svg('svg', { width, height, 'aria-hidden': 'true' }, svg('defs', {}, marker), ...paths);
  const boxes = nodes.filter((node) => at.has(node.id)).map((node) => {
    const { x, y } = at.get(node.id);
    const component = states.get(node.id);
    const needs = edges.filter((edge) => edge.target === node.id).map((edge) => name(edge.source));
    return h('button', { type: 'button', class: `ws-node ${node.enabled ? '' : 'off'} ${node.id === selected ? 'selected' : ''}`, style: `left:${x}px;top:${y}px;width:${WIDTH}px;height:${HEIGHT}px`, 'aria-label': `${node.name}, ${component?.state ?? 'idle'}${needs.length ? `, after ${needs.join(', ')}` : ''}`, dataset: { focus: `node-${node.id}` }, onClick: () => onPick(node.id) }, iconTile(...TILES[node.type]), h('span', { class: 'ws-node-text' }, h('span', { class: 'ws-node-name ellipsis' }, node.name), h('span', { class: 'ws-sub ellipsis' }, detail(node)), pill(component?.state ?? 'idle')));
  });
  return h('div', { class: 'ws-graph', 'data-scroll': 'graph' }, h('div', { class: 'ws-graph-inner', style: `width:${width}px;height:${height}px` }, canvas, boxes));
}

function svgTitle(text) {
  const node = svg('title');
  node.textContent = text;
  return node;
}
