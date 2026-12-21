import { h, icon } from './dom.js';

const ENTRIES = {
  overview: ['Home', 'home', 'blue'],
  projects: ['Projects', 'folder', 'blue'],
  runs: ['Run Manager', 'play', 'green'],
  terminal: ['Terminal', 'terminal', 'purple'],
  docker: ['Docker', 'container', 'sky'],
  environments: ['Environments', 'nodes', 'green'],
  monitoring: ['Monitoring', 'bars', 'orange'],
  logs: ['Logs', 'log', 'purple'],
  home: ['Git', 'git', 'red'],
  settings: ['Settings', 'settings', 'slate'],
};

export const MODULES = Object.entries(ENTRIES).map(([view, [label, iconName]]) => [view, label, iconName]);

export const moduleOf = (view) => {
  const [label, iconName, tone] = ENTRIES[view];
  return { label, iconName, tone };
};

export const iconTile = (iconName, tone, size = '') => h('span', { class: `icon-tile tone-${tone} ${size}`, 'aria-hidden': 'true' }, icon(iconName));

export function moduleTile(view, size = '') {
  const { iconName, tone } = moduleOf(view);
  return iconTile(iconName, tone, size);
}
