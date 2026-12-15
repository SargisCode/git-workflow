const PATHS = {
  repo: '<path d="M4 3.5A1.5 1.5 0 0 1 5.5 2H13v10H5.5A1.5 1.5 0 0 0 4 13.5v-10Z"/><path d="M4 13.5A1.5 1.5 0 0 0 5.5 15H13v-3"/><path d="M7 5h3"/>',
  chevron: '<path d="m4.5 6.5 3.5 3.5 3.5-3.5"/>',
  changes: '<rect x="2.5" y="2.5" width="11" height="11" rx="2.5"/><path d="M8 5.5v5M5.5 8h5"/>',
  history: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/>',
  branch: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5" r="1.5"/><path d="M4.5 5v6M11.5 6.5c0 3-7 2-7 4.5"/>',
  stash: '<path d="M2.5 5.5 8 2.5l5.5 3L8 8.5l-5.5-3Z"/><path d="m2.5 8.5 5.5 3 5.5-3"/><path d="m2.5 11 5.5 3 5.5-3"/>',
  fetch: '<path d="M8 2.5v8M5 7.5l3 3 3-3"/><path d="M3 13.5h10"/>',
  pull: '<path d="M8 2.5v9M4.5 8l3.5 3.5L11.5 8"/><circle cx="8" cy="14" r=".6"/>',
  push: '<path d="M8 13.5v-9M4.5 8 8 4.5 11.5 8"/><path d="M3 2.5h10"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5v3h-3"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
  alert: '<path d="M8 2.5 14 13H2L8 2.5Z"/><path d="M8 6.5v3M8 11.5v.2"/>',
  info: '<circle cx="8" cy="8" r="5.5"/><path d="M8 7.5v3.5M8 5v.2"/>',
  close: '<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  folder: '<path d="M2.5 4.5a1 1 0 0 1 1-1H6l1.5 1.5h5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-8Z"/>',
  sun: '<circle cx="8" cy="8" r="2.8"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1"/>',
  moon: '<path d="M13 9.6A5.2 5.2 0 0 1 6.4 3a5.2 5.2 0 1 0 6.6 6.6Z"/>',
  monitor: '<rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M6 13.5h4M8 11v2.5"/>',
  sparkle: '<path d="M8 2.5 9.2 6.8 13.5 8l-4.3 1.2L8 13.5 6.8 9.2 2.5 8l4.3-1.2L8 2.5Z"/>',
  trash: '<path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8.5h5l.5-8.5"/>',
  edit: '<path d="M10.5 3 13 5.5 6 12.5H3.5V10L10.5 3Z"/>',
  logo: '<circle cx="5" cy="4" r="1.6"/><circle cx="5" cy="12" r="1.6"/><circle cx="11.5" cy="8" r="1.6"/><path d="M5 5.6v4.8M6.4 4.7c3.6.6 3.7 2.1 3.7 3.3M6.4 11.3c3.6-.6 3.7-2.1 3.7-3.3"/>',
  inbox: '<path d="M2.5 9.5 4 3.5h8l1.5 6v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-3Z"/><path d="M2.5 9.5H6l.8 1.5h2.4l.8-1.5h3.5"/>',
  apps: '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.2"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1.2"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1.2"/><rect x="9" y="9" width="4.5" height="4.5" rx="1.2"/>',
  arrowUp: '<path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7"/>',
  eye: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z"/><circle cx="8" cy="8" r="2"/>',
  eyeOff: '<path d="M2.5 2.5l11 11"/><path d="M6.6 4A6.6 6.6 0 0 1 8 3.5C12 3.5 14.5 8 14.5 8a11 11 0 0 1-1.9 2.5M10.8 11.6A6.3 6.3 0 0 1 8 12.5C4 12.5 1.5 8 1.5 8a11.3 11.3 0 0 1 2.6-3"/><path d="M6.6 6.6a2 2 0 0 0 2.8 2.8"/>',
  lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
  fingerprint: '<path d="M4.5 12.5c.8-1.5 1-3 1-4.5a2.5 2.5 0 0 1 5 0c0 1.2-.1 2.4-.4 3.5"/><path d="M8 8c0 2.2-.4 4.2-1.3 5.8"/><path d="M3 10c.3-.7.5-1.3.5-2a4.5 4.5 0 0 1 8.3-2.4M12.4 8c0 1.5-.1 2.9-.5 4.2"/>',
  dotSmall: '<circle cx="8" cy="8" r="1.5"/>',
  home: '<path d="M2.5 7.5 8 3l5.5 4.5"/><path d="M4 6.5v7h8v-7"/><path d="M6.5 13.5v-3.5h3v3.5"/>',
  user: '<circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.6-2.4 2.6-3.8 5-3.8s4.4 1.4 5 3.8"/>',
  github: '<path d="M6 13c-3 .9-3-1.5-4.2-1.8M10 14.5v-2.3c0-.7.1-1.2-.4-1.6 1.7-.2 3.4-.8 3.4-3.6 0-.8-.3-1.5-.8-2.1.1-.5.1-1.2-.1-2 0 0-.6-.2-2.1.8a7.2 7.2 0 0 0-3.8 0C4.7 2.7 4.1 2.9 4.1 2.9c-.2.8-.2 1.5-.1 2-.5.6-.8 1.3-.8 2.1 0 2.8 1.7 3.4 3.4 3.6-.4.4-.5.9-.4 1.5v2.4"/>',
  key: '<circle cx="5.5" cy="10.5" r="2.5"/><path d="M7.3 8.7 13 3M11 5l1.5 1.5M9.5 6.5 11 8"/>',
  tag: '<path d="M2.5 8.6V3.2c0-.4.3-.7.7-.7h5.4l4.9 4.9a1 1 0 0 1 0 1.4l-4 4a1 1 0 0 1-1.4 0z"/><circle cx="5.6" cy="5.6" r="1"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/>',
  move: '<path d="M2.5 8h9M8.5 4.5 12 8l-3.5 3.5"/><path d="M13.5 3v10"/>',
  external: '<path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5"/><path d="M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3"/>',
  arrowLeft: '<path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5"/>',
  fit: '<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>',
  arrowDown: '<path d="M8 3.5v9M4.5 9 8 12.5 11.5 9"/>',
};

export function iconMarkup(name) {
  const body = PATHS[name] ?? '';
  return `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export function hydrateIcons(root = document) {
  for (const node of root.querySelectorAll('[data-icon]:empty')) node.innerHTML = iconMarkup(node.dataset.icon);
}
