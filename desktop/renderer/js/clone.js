import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { timeAgo } from './format.js';
import { dialog, showError, toast } from './ui.js';

const POLL_MS = 250;
const PHASE_LABELS = {
  Connecting: 'Connecting…',
  'Counting objects': 'Counting objects',
  'Compressing objects': 'Compressing objects',
  'Receiving objects': 'Downloading',
  'Resolving deltas': 'Resolving deltas',
  'Updating files': 'Writing files',
  'Checking out files': 'Writing files',
  'Filtering content': 'Filtering content',
};

function groupParent(group) {
  const parents = (group?.repositories ?? []).map((dir) => dir.replace(/[\\/][^\\/]+[\\/]?$/, '')).filter(Boolean);
  if (!parents.length) return null;
  const counts = new Map();
  for (const parent of parents) counts.set(parent, (counts.get(parent) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

export class CloneDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open(initialUrl = '', { group = null } = {}) {
    const app = this.#app;
    const state = { parent: '', name: '', nameEdited: false, preview: null, running: false, cancelled: false, token: 0 };
    try {
      state.parent = groupParent(group) ?? (await call('clone.defaults')).parent;
    } catch (error) {
      showError(error);
      return;
    }
    const url = h('input', { type: 'text', placeholder: 'https://github.com/owner/repo.git · git@host:owner/repo.git · owner/repo', spellcheck: 'false', autocomplete: 'off', value: initialUrl });
    const urlNote = h('div', { class: 'field-note' });
    const name = h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', placeholder: 'repository' });
    const parentLabel = h('span', { class: 'clone-parent', title: state.parent }, state.parent);
    const target = h('div', { class: 'clone-target' });
    const progress = h('div', { class: 'clone-progress', hidden: true });
    const errorBox = h('div', { class: 'clone-error', hidden: true });
    const github = h('div', { class: 'clone-github' });
    const inputs = [url, name];
    let refresh = () => {};

    const update = () => {
      const folder = name.value.trim();
      replace(target, folder && state.parent ? [icon('folder'), h('span', {}, 'Clones into '), h('code', {}, `${state.parent.replace(/\/$/, '')}/${folder}`)] : null);
      refresh();
    };
    const setUrl = (value) => {
      url.value = value;
      checkUrl();
    };
    const checkUrl = async () => {
      const token = ++state.token;
      const value = url.value.trim();
      if (!value) {
        state.preview = null;
        replace(urlNote);
        urlNote.className = 'field-note';
        if (!state.nameEdited) name.value = '';
        update();
        return;
      }
      const preview = await call('clone.preview', { url: value }).catch((error) => ({ ok: false, message: error.message }));
      if (token !== state.token) return;
      state.preview = preview;
      if (preview.ok) {
        urlNote.className = 'field-note ok';
        replace(urlNote, icon('check'), preview.url !== value ? `Clones ${preview.url}` : `${preview.kind === 'local' ? 'Local folder' : preview.kind.toUpperCase()}${preview.host ? ` · ${preview.host}` : ''}`);
        if (!state.nameEdited) name.value = preview.name;
      } else {
        urlNote.className = 'field-note bad';
        replace(urlNote, icon('alert'), preview.message, preview.hint ? h('span', { class: 'muted' }, ` ${preview.hint}`) : null);
      }
      update();
    };
    let typing = null;
    url.addEventListener('input', () => {
      clearTimeout(typing);
      typing = setTimeout(checkUrl, 180);
    });
    name.addEventListener('input', () => {
      state.nameEdited = name.value.trim() !== '' && name.value.trim() !== state.preview?.name;
      update();
    });

    const choose = button('Choose…', {
      small: true,
      iconName: 'folder',
      onClick: async () => {
        const chosen = await call('clone.chooseFolder', { current: state.parent }).catch((error) => (showError(error), null));
        if (!chosen) return;
        state.parent = chosen;
        parentLabel.textContent = chosen;
        parentLabel.title = chosen;
        update();
      },
    });

    const showProgress = (status) => {
      progress.hidden = false;
      const phase = PHASE_LABELS[status?.phase] ?? status?.phase ?? 'Starting…';
      const percent = Number.isFinite(status?.percent) ? status.percent : 0;
      const bar = h('div', { class: 'clone-bar' }, h('span', { style: `width: ${status?.step >= 0 ? percent : 4}%` }));
      replace(progress, h('div', { class: 'clone-progress-head' }, h('span', { class: 'spin-dot' }), h('strong', {}, phase), status?.step >= 0 ? h('span', { class: 'muted' }, `${percent}%`) : null), bar);
    };

    const actions = [
      {
        label: 'Cancel',
        value: async () => {
          if (!state.running) return null;
          state.cancelled = true;
          await call('clone.cancel').catch(() => {});
          return undefined;
        },
      },
      {
        label: 'Clone',
        primary: true,
        disabled: () => state.running || !state.preview?.ok || !name.value.trim() || !state.parent,
        value: async () => {
          state.running = true;
          state.cancelled = false;
          errorBox.hidden = true;
          for (const input of inputs) input.disabled = true;
          choose.disabled = true;
          github.classList.add('disabled');
          refresh();
          showProgress({ phase: 'Connecting', step: -1 });
          const poll = setInterval(async () => {
            const status = await call('clone.status').catch(() => null);
            if (status?.running && state.running) showProgress(status);
          }, POLL_MS);
          try {
            const result = await call('clone.start', { url: url.value.trim(), parent: state.parent, name: name.value.trim() });
            return result;
          } catch (error) {
            replace(errorBox, icon('alert'), h('div', {}, h('strong', {}, error.message), error.hint ? h('div', { class: 'muted' }, error.hint) : null));
            errorBox.hidden = false;
            progress.hidden = true;
            return undefined;
          } finally {
            clearInterval(poll);
            state.running = false;
            for (const input of inputs) input.disabled = false;
            choose.disabled = false;
            github.classList.remove('disabled');
            refresh();
          }
        },
      },
    ];

    this.#loadGitHub(github, (repo) => {
      if (state.running) return;
      state.nameEdited = false;
      setUrl(repo.httpsUrl);
      url.focus();
    });

    const body = [
      github,
      h('label', { class: 'field' }, 'Repository address', url, urlNote),
      h('div', { class: 'clone-row' }, h('div', { class: 'field' }, h('span', {}, 'Location'), h('div', { class: 'clone-location' }, icon('folder'), parentLabel, choose)), h('label', { class: 'field' }, 'Folder name', name)),
      target,
      progress,
      errorBox,
    ];
    const pending = dialog({
      title: group ? `Clone into “${group.name}”` : 'Clone a repository',
      description: group ? `Download a copy of a remote repository and add it to the “${group.name}” group.` : 'Download a copy of a remote repository and open it here.',
      body,
      actions,
      size: 'clone',
      initialFocus: url,
    });
    refresh = () => {
      for (const action of actions) if (action.disabled && action.node) action.node.disabled = action.disabled();
      const cancel = actions[0].node;
      if (cancel) cancel.textContent = state.running ? 'Stop' : 'Cancel';
    };
    if (initialUrl) checkUrl();
    update();
    const result = await pending;
    if (!result) {
      if (state.running) await call('clone.cancel').catch(() => {});
      return;
    }
    const clonedName = result.cloned.path.split(/[\\/]/).pop();
    if (group) {
      try {
        await call('groups.add', { group: group.name, path: result.cloned.path });
        toast('success', `Cloned ${clonedName} into “${group.name}”`, { detail: result.cloned.path });
      } catch (error) {
        toast('success', `Cloned ${clonedName}`, { detail: result.cloned.path });
        showError(error);
      }
      await app.adoptSummary(result.summary, { group: group.name });
      return;
    }
    toast('success', `Cloned ${clonedName}`, { detail: result.cloned.path });
    await app.adoptSummary(result.summary);
  }

  async #loadGitHub(node, onPick) {
    let data;
    try {
      data = await call('github.repositories');
    } catch (error) {
      replace(node, h('div', { class: 'field-note bad' }, icon('alert'), `Your GitHub repositories could not be listed: ${error.message}`));
      return;
    }
    if (!data.linked) {
      replace(node, h('div', { class: 'clone-hint' }, icon('github'), h('span', {}, 'Link GitHub in Account Settings to pick from your repositories and clone private ones over https.')));
      return;
    }
    const filter = h('input', { type: 'text', class: 'filter', placeholder: `Filter ${data.repositories.length} repositories of ${data.login}`, spellcheck: 'false', 'data-enter': 'local' });
    const list = h('div', { class: 'clone-repos', 'data-enter': 'local' });
    const draw = () => {
      const query = filter.value.trim().toLowerCase();
      const matches = data.repositories.filter((repo) => !query || repo.fullName.toLowerCase().includes(query) || repo.description?.toLowerCase().includes(query)).slice(0, 100);
      replace(
        list,
        matches.length
          ? matches.map((repo) =>
              h(
                'button',
                { type: 'button', class: 'clone-repo', title: repo.httpsUrl, onClick: () => onPick(repo) },
                h('div', { class: 'clone-repo-title' }, h('strong', {}, repo.fullName), repo.private ? h('span', { class: 'tag amber' }, 'private') : null, repo.fork ? h('span', { class: 'tag' }, 'fork') : null),
                h('div', { class: 'clone-repo-meta' }, repo.description ? h('span', { class: 'clone-repo-desc' }, repo.description) : null, repo.updated ? h('span', { class: 'muted' }, timeAgo(Math.round(repo.updated / 1000))) : null),
              ),
            )
          : h('div', { class: 'diff-note' }, query ? 'No repository matches.' : 'No repositories on this account.'),
      );
    };
    filter.addEventListener('input', draw);
    filter.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        list.querySelector('.clone-repo')?.click();
      }
    });
    draw();
    replace(node, h('div', { class: 'field' }, h('span', {}, icon('github'), ` Your GitHub repositories`), filter, list));
  }
}
