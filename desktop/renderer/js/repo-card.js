import { button, h, icon } from './dom.js';
import { fullDate, plural, timeAgo } from './format.js';

export const STATES = {
  clean: { label: 'Clean', tone: 'green' },
  changes: { label: 'Changes', tone: 'amber' },
  sync: { label: 'Out of sync', tone: 'accent' },
  attention: { label: 'Needs attention', tone: 'red' },
  missing: { label: 'Folder missing', tone: 'muted' },
  error: { label: 'Unreadable', tone: 'red' },
};

export function changeChips(changes) {
  const chips = [
    changes.conflicted ? h('span', { class: 'tag red' }, plural(changes.conflicted, 'conflict')) : null,
    changes.staged ? h('span', { class: 'tag green' }, `${changes.staged} staged`) : null,
    changes.unstaged ? h('span', { class: 'tag amber' }, `${changes.unstaged} modified`) : null,
    changes.untracked ? h('span', { class: 'tag blue' }, `${changes.untracked} new`) : null,
  ].filter(Boolean);
  return chips.length ? chips : [h('span', { class: 'tag' }, 'No local changes')];
}

function quiet(run) {
  return (event) => {
    event.stopPropagation();
    run(event.currentTarget);
  };
}

function cardActions(item, { isCurrent, open, reveal, move, remove }) {
  const usable = !item.missing && !item.error;
  return h(
    'div',
    { class: 'repo-card-actions' },
    usable ? button(isCurrent ? 'Show' : 'Open', { small: true, kind: 'primary', title: isCurrent ? 'Go to this repository' : 'Open this repository', onClick: quiet(open) }) : null,
    !item.missing && reveal ? button('', { small: true, kind: 'ghost', iconName: 'folder', title: 'Show in the file manager', onClick: quiet(reveal) }) : null,
    move ? button('', { small: true, kind: 'ghost', iconName: 'move', title: move.title, onClick: quiet(move.run) }) : null,
    remove ? button('', { small: true, kind: 'ghost danger', iconName: remove.icon ?? 'trash', title: remove.title, onClick: quiet(remove.run) }) : null,
  );
}

function forecastTag(forecast) {
  if (!forecast) return null;
  const files = forecast.files === 1 ? '1 file' : `${forecast.files} files`;
  return h('span', { class: 'tag red', title: `Merging ${forecast.target} now would conflict in ${files} (as of the last fetch)` }, `conflicts with ${forecast.target}`);
}

function branchRow(item) {
  const detached = `detached at ${item.head?.slice(0, 7) ?? '—'}`;
  const upstream = item.upstream ? h('span', { class: 'tag blue' }, item.upstream) : h('span', { class: 'tag' }, item.head ? 'not published' : 'no commits');
  return h(
    'div',
    { class: 'repo-card-branch' },
    icon('branch'),
    h('span', { class: 'branch-name' }, item.branch ?? detached),
    upstream,
    item.ahead ? h('span', { class: 'tag accent', title: 'Commits to push' }, `↑${item.ahead}`) : null,
    item.behind ? h('span', { class: 'tag amber', title: 'Commits to pull (as of the last fetch)' }, `↓${item.behind}`) : null,
    forecastTag(item.forecast),
  );
}

function registrationTag(item, label, labelTitle) {
  if (label) return h('span', { class: 'tag mono', title: labelTitle }, label);
  if (item.registered === false) return h('span', { class: 'tag', title: 'Not registered with git-workflow' }, 'not registered');
  return null;
}

function changesRow(item, label, labelTitle) {
  return h('div', { class: 'repo-card-changes' }, changeChips(item.changes ?? {}), item.stashes ? h('span', { class: 'tag violet' }, plural(item.stashes, 'stash', 'stashes')) : null, registrationTag(item, label, labelTitle));
}

export function repoCard(app, item, { reveal, remove, move = null, missingNote, reasons = null, label = null, labelTitle = 'Registration' } = {}) {
  const state = STATES[item.state] ?? STATES.error;
  const isCurrent = item.path === app.state?.repository.root;
  const open = () => !item.missing && app.openRepository(item.path);
  const actions = cardActions(item, { isCurrent, open, reveal, move, remove });
  const head = h(
    'div',
    { class: 'repo-card-head' },
    icon('repo', 'repo-icon'),
    h('div', { class: 'repo-text' }, h('span', { class: 'repo-name' }, item.name, isCurrent ? h('span', { class: 'tag accent', style: 'margin-left:8px' }, 'open') : null), h('span', { class: 'repo-path', title: item.path }, item.path)),
    h('span', { class: `state-pill ${state.tone}` }, h('span', { class: 'dot' }), state.label),
  );
  const reasonRow = reasons?.length ? h('div', { class: 'repo-card-reasons' }, icon('alert'), reasons.join(' · ')) : null;
  if (item.missing || item.error) {
    return h('div', { class: `repo-card ${item.state}` }, head, reasonRow, h('div', { class: 'repo-card-note' }, item.missing ? missingNote ?? 'The folder no longer exists.' : item.error), actions);
  }
  return h(
    'div',
    { class: `repo-card ${item.state}${isCurrent ? ' current' : ''}`, onClick: open, title: isCurrent ? 'This repository is open. Click to go to it' : 'Open this repository' },
    head,
    reasonRow,
    branchRow(item),
    item.operation && !reasons ? h('div', { class: 'repo-card-note warn' }, icon('alert'), `A ${item.operation} is in progress.`) : null,
    changesRow(item, label, labelTitle),
    item.lastCommit
      ? h(
          'div',
          { class: 'repo-card-commit' },
          h('div', { class: 'list-title', title: item.lastCommit.subject }, item.lastCommit.subject),
          h('div', { class: 'list-meta' }, h('span', { class: 'sha' }, item.lastCommit.short), h('span', {}, item.lastCommit.author), h('span', { title: fullDate(item.lastCommit.date) }, timeAgo(item.lastCommit.date))),
        )
      : h('div', { class: 'repo-card-commit' }, h('div', { class: 'list-meta' }, 'No commits yet')),
    actions,
  );
}
