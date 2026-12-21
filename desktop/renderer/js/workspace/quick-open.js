import { h, icon, replace } from '../dom.js';
import { MODULES } from '../modules.js';

const REPOSITORY = [['changes', 'Changes', 'changes'], ['history', 'History', 'history'], ['branches', 'Branches', 'branch'], ['remotes', 'Remotes', 'remote'], ['stashes', 'Stashes', 'stash'], ['tags', 'Tags', 'tag']];
const DOCKER = [['containers', 'Containers', 'container'], ['images', 'Images', 'image'], ['volumes', 'Volumes', 'volume'], ['networks', 'Networks', 'network'], ['compose', 'Compose', 'layers']];
const base = (dir) => dir.split(/[\\/]/).filter(Boolean).at(-1) ?? dir;

export function score(text, query) {
  const haystack = text.toLowerCase();
  const direct = haystack.indexOf(query);
  if (direct !== -1) return 1000 - direct - haystack.length / 100;
  let from = 0;
  let gaps = 0;
  for (const char of query) {
    const at = haystack.indexOf(char, from);
    if (at === -1) return -1;
    gaps += at - from;
    from = at + 1;
  }
  return 400 - gaps - haystack.length / 100;
}

function commands(app) {
  const { projects, configurations, environments, executions } = app.store.data;
  const live = executions.filter((entry) => ['starting', 'running'].includes(entry.state));
  const { actions } = app;
  return [
    ...MODULES.map(([view, label, iconName]) => ({ label: `Go to ${label}`, icon: iconName, run: () => app.show(view) })),
    ...(app.state ? REPOSITORY.map(([view, label, iconName]) => ({ label: `Go to ${label}`, hint: app.state.repository.name, icon: iconName, run: () => app.show(view) })) : []),
    ...DOCKER.map(([tab, label, iconName]) => ({ label: `Go to ${label}`, hint: 'Docker', icon: iconName, run: () => app.openDocker(tab) })),
    { label: 'New terminal', icon: 'terminal', run: () => actions.openTerminal() },
    { label: 'Add project', icon: 'plus', run: () => app.command('register-project') },
    { label: 'Stop all processes', icon: 'stop', run: () => actions.stopAll() },
    ...projects.flatMap((project) => [
      { label: project.name, hint: 'Project', icon: 'folder', run: () => app.openProject(project.id) },
      { label: `Terminal in ${project.name}`, icon: 'terminal', run: () => actions.openTerminal({ projectId: project.id }) },
      project.metadata.isGitRepository ? { label: `Open ${project.name} in Git`, icon: 'repo', run: () => actions.openInGit(project) } : null,
    ]),
    ...configurations.filter((entry) => entry.enabled).map((entry) => ({ label: `Start ${entry.name}`, hint: app.store.project(entry.projectId)?.name, icon: 'play', run: () => actions.start(entry) })),
    ...live.map((entry) => ({ label: `Stop ${entry.name}`, hint: entry.projectName, icon: 'stop', run: () => actions.stop(entry) })),
    ...environments.flatMap((entry) => [{ label: entry.name, hint: 'Environment', icon: 'layers', run: () => app.openEnvironment(entry.id) }, { label: `Start ${entry.name}`, hint: 'Environment', icon: 'play', run: () => actions.startEnvironment(entry) }]),
    ...app.groups.map((group) => ({ label: group.name, hint: 'Repository group', icon: 'apps', run: () => app.showGroup(group.name) })),
    ...[...new Set([...(app.summary?.recent ?? []), ...app.groups.flatMap((group) => group.repositories ?? [])])].map((dir) => ({ label: base(dir), hint: `Repository · ${dir}`, icon: 'repo', run: () => app.openRepository(dir) })),
    ...(app.dockerContainers ?? []).map((entry) => ({ label: entry.name, hint: `Container · ${entry.image}`, icon: 'container', run: () => app.openContainer(entry.id) })),
    ...configurations.map((entry) => ({ label: entry.name, hint: `Run configuration · ${app.store.project(entry.projectId)?.name ?? ''}`, icon: 'circlePlay', run: () => app.openRuns('configurations', entry.id) })),
  ].filter(Boolean);
}

export function quickOpen(app) {
  const root = document.getElementById('overlay-root');
  if (root.querySelector('.ws-quick-open')) return;
  const all = commands(app);
  let shown = [];
  let active = 0;
  const list = h('div', { class: 'popover-list', role: 'listbox', id: 'ws-quick-list' });
  const close = () => backdrop.remove();
  const run = (entry) => {
    close();
    void entry?.run();
  };
  const mark = () => {
    [...list.children].forEach((node, index) => {
      node.classList.toggle('focus', index === active);
      node.setAttribute('aria-selected', String(index === active));
    });
    list.children[active]?.scrollIntoView({ block: 'nearest' });
  };
  const draw = () => {
    const query = input.value.trim().toLowerCase();
    shown = (query ? all.map((entry) => ({ entry, rank: score(`${entry.label} ${entry.hint ?? ''}`, query) })).filter(({ rank }) => rank >= 0).sort((a, b) => b.rank - a.rank).map(({ entry }) => entry) : all).slice(0, 30);
    active = 0;
    replace(list, shown.length ? shown.map((entry) => h('button', { type: 'button', role: 'option', tabindex: '-1', class: 'popover-item', onClick: () => run(entry) }, icon(entry.icon), h('span', { class: 'grow' }, entry.label), entry.hint ? h('span', { class: 'sub' }, entry.hint) : null)) : h('div', { class: 'ws-none' }, 'Nothing matches.'));
    mark();
  };
  const input = h('input', { type: 'search', placeholder: 'Go to, start or stop…', 'aria-label': 'Quick open', role: 'combobox', 'aria-controls': 'ws-quick-list', 'aria-expanded': 'true', spellcheck: 'false', onInput: draw });
  const box = h('div', { class: 'ws-quick-open', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Quick open' }, h('div', { class: 'popover-search' }, input), list);
  const backdrop = h('div', { class: 'backdrop', onMousedown: (event) => event.target === backdrop && close(), onKeydown: (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && shown.length) {
      active = (active + step + shown.length) % shown.length;
      mark();
    } else if (event.key === 'Enter') run(shown[active]);
    else if (event.key === 'Escape') close();
    else return;
    event.preventDefault();
    event.stopPropagation();
  } }, box);
  root.append(backdrop);
  draw();
  input.focus();
}
