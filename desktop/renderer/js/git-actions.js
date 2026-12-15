import { call } from './api.js';
import { h, icon, replace } from './dom.js';
import { plural, timeAgo } from './format.js';
import { confirmWithPreview, impactBody } from './impact.js';
import { confirm, dialog, showError, toast } from './ui.js';

const RESET_MODES = [
  { mode: 'soft', label: 'Soft', detail: 'Keep the changes of the later commits, staged.' },
  { mode: 'mixed', label: 'Mixed', detail: 'Keep the changes of the later commits, unstaged.' },
  { mode: 'hard', label: 'Hard', detail: 'Throw away the later commits and every uncommitted change.', danger: true },
];

export class GitActions {
  #app;

  constructor(app) {
    this.#app = app;
  }

  get #branch() {
    return this.#app.state?.repository.branch ?? null;
  }

  async merge(ref) {
    const branch = this.#branch;
    if (!branch) return toast('error', 'Switch to a branch first', { detail: 'HEAD is detached, so there is nothing to merge into.' });
    const noFf = h('input', { type: 'checkbox' });
    const ok = await dialog({
      title: `Merge “${ref}” into “${branch}”?`,
      description: `The commits of ${ref} that ${branch} does not have yet are brought into ${branch}.`,
      body: [
        h('label', { class: 'check' }, noFf, h('span', {}, 'Always create a merge commit', h('span', { class: 'muted' }, ' · even when a fast-forward is possible'))),
        this.#dirtyNote(),
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Merge', primary: true, value: () => ({ noFastForward: noFf.checked }) },
      ],
    });
    if (ok) await this.#mayConflict(() => call('merge', { ref, ...ok }), 'Merged.');
  }

  async rebase(onto) {
    const branch = this.#branch;
    if (!branch) return toast('error', 'Switch to a branch first', { detail: 'HEAD is detached, so there is nothing to rebase.' });
    const published = Boolean(this.#app.state?.repository.upstream);
    const ok = await confirm({
      title: `Rebase “${branch}” onto “${onto}”?`,
      description: `Your commits on ${branch} are replayed on top of ${onto}, as if you had started from it. They get new commit IDs.${published ? ` ${branch} is already pushed, so publishing the result needs a force push.` : ''}`,
      confirmLabel: 'Rebase',
    });
    if (!ok) return;
    const result = await this.#mayConflict(() => call('rebase', { onto }), 'Rebased.');
    if (result?.ok && result.rewritten && published) {
      toast('info', 'The branch was rewritten', { detail: 'Publish it with Repository → Force Push, or Force push in the Push dialog, after checking nobody else pushed to it.' });
    }
  }

  async pullFrom(preset = null) {
    const branch = this.#branch;
    if (!branch) return toast('error', 'Switch to a branch first', { detail: 'HEAD is detached, so there is nothing to pull into.' });
    let branches;
    try {
      branches = await call('branches');
    } catch (error) {
      return showError(error);
    }
    const remote = branches.remote.map((entry) => entry.name);
    const local = branches.local.map((entry) => entry.name).filter((name) => name !== branch);
    if (!remote.length && !local.length) return toast('error', 'There is no other branch to pull from');
    const chosen = [preset, ...['origin/main', 'origin/master', 'origin/develop', 'main', 'master'].filter((name) => name !== branch)].find((name) => remote.includes(name) || local.includes(name)) ?? remote[0] ?? local[0];
    const select = h(
      'select',
      { class: 'pull-from-branch' },
      remote.length ? h('optgroup', { label: 'On the remote (fetched first)' }, remote.map((name) => h('option', { value: name, selected: name === chosen }, name))) : null,
      local.length ? h('optgroup', { label: 'On this computer' }, local.map((name) => h('option', { value: name, selected: name === chosen }, name))) : null,
    );
    let mode = localStorage.getItem('pullMode') === 'rebase' ? 'rebase' : 'merge';
    const published = Boolean(this.#app.state?.repository.upstream);
    const noFf = h('input', { type: 'checkbox' });
    const modes = h('div', { class: 'choice-list' });
    const explain = h('div', { class: 'field-note' });
    const options = h('label', { class: 'check' }, noFf, h('span', {}, 'Always create a merge commit', h('span', { class: 'muted' }, ' · even when a fast-forward is possible')));
    const draw = () => {
      const source = select.value;
      const fetched = remote.includes(source);
      replace(
        modes,
        [
          ['merge', 'Merge', `Bring the new commits of ${source} into ${branch} with a merge commit. Your commits keep their IDs.`],
          ['rebase', 'Rebase', `Replay your commits on top of ${source}, for a straight history. They get new commit IDs.`],
        ].map(([value, label, detail]) =>
          h(
            'label',
            { class: `choice-card${value === mode ? ' selected' : ''}` },
            h('input', { type: 'radio', name: 'pull-from-mode', checked: value === mode, onChange: () => ((mode = value), draw()) }),
            h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, label), h('div', { class: 'list-meta' }, detail)),
          ),
        ),
      );
      options.hidden = mode !== 'merge';
      explain.textContent = [
        fetched ? `The latest ${source} is fetched from ${source.split('/')[0]} first.` : `${source} is used as it is on this computer; it is not fetched.`,
        mode === 'rebase' && published ? `${branch} is already pushed, so publishing the result needs a force push.` : null,
      ].filter(Boolean).join(' ');
    };
    select.addEventListener('change', draw);
    draw();
    const request = await dialog({
      title: `Pull another branch into “${branch}”`,
      description: 'Bring the changes of another branch, such as main, into the branch you are working on.',
      initialFocus: select,
      body: [h('label', { class: 'field' }, 'From branch', select), modes, options, explain, this.#dirtyNote()],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Pull', primary: true, disabled: () => !select.value, value: () => ({ branch: select.value, mode, noFastForward: mode === 'merge' && noFf.checked }) },
      ],
    });
    if (!request) return;
    const result = await this.#mayConflict(() => call('pullFrom', request), request.mode === 'rebase' ? 'Rebased.' : 'Merged.');
    if (result?.ok && result.rewritten && published) {
      toast('info', 'The branch was rewritten', { detail: 'Publish it with Repository → Force Push, or Force push in the Push dialog, after checking nobody else pushed to it.' });
    }
  }

  async cherryPick(commit) {
    const target = this.#branch ?? 'HEAD';
    const ok = await confirm({
      title: 'Cherry-pick this commit?',
      description: `A copy of ${commit.short} “${commit.subject}” is committed on top of ${target}.`,
      confirmLabel: 'Cherry-pick',
    });
    if (ok) await this.#mayConflict(() => call('cherryPick', { sha: commit.sha }), 'Cherry-picked.');
  }

  async revert(commit) {
    const ok = await confirm({
      title: 'Revert this commit?',
      description: `A new commit is added that undoes the changes of ${commit.short} “${commit.subject}”. History is kept, so this is safe on pushed branches.`,
      confirmLabel: 'Revert',
    });
    if (ok) await this.#mayConflict(() => call('revert', { sha: commit.sha }), 'Reverted.');
  }

  async reset(commit) {
    const branch = this.#branch ?? 'HEAD';
    let mode = 'mixed';
    const body = h('div', { class: 'choice-list' });
    const note = h('div', { class: 'banner error' });
    const draw = () => {
      replace(
        body,
        RESET_MODES.map((entry) =>
          h(
            'label',
            { class: `choice-card${entry.mode === mode ? ' selected' : ''}` },
            h('input', { type: 'radio', name: 'reset-mode', checked: entry.mode === mode, onChange: () => ((mode = entry.mode), draw()) }),
            h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, entry.label), h('div', { class: 'list-meta' }, entry.detail)),
          ),
        ),
      );
      note.hidden = mode !== 'hard';
      replace(note, icon('alert'), h('span', { class: 'grow' }, 'Uncommitted changes are lost for good. Commits after this one can only be found again through the reflog.'));
      body.dispatchEvent(new Event('change', { bubbles: true }));
    };
    draw();
    const leaving = h('div', {});
    call('previewImpact', { action: 'reset', sha: commit.sha, mode: 'mixed' })
      .then((preview) => replace(leaving, preview.total ? impactBody({ ...preview, recover: null }, { commitsTitle: `Leaving ${branch}` }) : null))
      .catch(() => {});
    const ok = await dialog({
      title: `Reset “${branch}” to ${commit.short}?`,
      description: `“${commit.subject}” becomes the last commit of ${branch}.`,
      wide: true,
      body: [body, note, leaving, this.#app.state?.repository.upstream ? h('div', { class: 'field-note' }, 'If the later commits were already pushed, publishing this needs a force push.') : null],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Reset', primary: true, value: () => mode },
      ],
    });
    if (!ok) return;
    if (ok === 'hard' && !(await confirmWithPreview({ request: { action: 'reset', sha: commit.sha, mode: 'hard' }, title: 'Discard everything after this commit?', description: `${branch} moves back to ${commit.short} and the working tree is made to match it exactly. Uncommitted changes cannot be undone from the app.`, confirmLabel: 'Reset hard', commitsTitle: `Leaving ${branch}` }))) return;
    await this.#app.act(() => call('reset', { sha: commit.sha, mode: ok }), 'Reset.');
  }

  async undoLastCommit() {
    let last;
    try {
      last = await call('lastCommit');
    } catch (error) {
      return showError(error);
    }
    if (!last) return toast('error', 'There is no commit to undo');
    const pushed = last.pushedTo.length;
    const ok = await confirm({
      title: 'Undo the last commit?',
      description: `“${last.subject}” is removed from ${this.#branch ?? 'HEAD'} and its changes go back to Staged, so you can fix them and commit again.${pushed ? ` It is already on ${last.pushedTo.join(', ')}: publishing the result needs a force push, which rewrites history others may have.` : ''}`,
      confirmLabel: 'Undo commit',
      danger: pushed > 0,
    });
    if (ok) await this.#app.act(() => call('undoLastCommit', { sha: last.sha }), 'Undone.');
  }

  async discard(files) {
    if (!files.length) return;
    const ok = await confirmWithPreview({
      request: { action: 'discard', paths: files.map((file) => file.path) },
      title: files.length === 1 ? `Discard the changes in ${files[0].path}?` : `Discard the changes in ${plural(files.length, 'file')}?`,
      description: 'Edits that are not staged are thrown away; staged changes are kept. New files go to the Trash.',
      confirmLabel: 'Discard',
    });
    if (ok) await this.#app.act(() => call('discard', { paths: files.map((file) => file.path) }), 'Discarded.');
  }

  async forcePush() {
    const repository = this.#app.state?.repository;
    if (!repository?.branch) return toast('error', 'Switch to a branch first');
    if (!repository.upstream) return toast('error', 'This branch is not published yet', { detail: 'Use Push to publish it.' });
    if (!(await this.#app.automation.gate('pre-push'))) return;
    const ok = await confirmWithPreview({
      request: { action: 'forcePush' },
      title: `Force push “${repository.branch}”?`,
      description: `${repository.upstream} is replaced by your version of the branch. This is needed after a rebase, amend or undo of pushed commits. It is refused if someone pushed there since your last fetch, so their work is not lost.`,
      confirmLabel: 'Force push',
      commitsTitle: `Removed from ${repository.upstream}`,
    });
    if (ok) await this.#app.act(() => call('forcePush'), 'Force-pushed.');
  }

  async deleteRemoteBranch(name) {
    const ok = await confirmWithPreview({
      request: { action: 'deleteRemoteBranch', name },
      title: `Delete “${name}” on the remote?`,
      description: 'The branch is removed from the remote for everyone. Local branches, yours or anyone else’s, are not touched.',
      confirmLabel: 'Delete on remote',
      commitsTitle: 'Only on this branch',
    });
    if (ok) await this.#app.act(() => call('deleteRemoteBranch', { name }), 'Deleted.');
  }

  async createTag(target = 'HEAD', label = null) {
    const name = h('input', { type: 'text', placeholder: 'v1.2.0', spellcheck: 'false', autocomplete: 'off' });
    const message = h('textarea', { rows: 3, placeholder: 'What is in this release? (optional: adds an annotated tag)' });
    const remotes = (await call('remotes').catch(() => [])).map((entry) => entry.name);
    const push = h('input', { type: 'checkbox', checked: remotes.length > 0, disabled: remotes.length === 0 });
    const request = await dialog({
      title: 'New tag',
      description: `Marks ${label ?? (target === 'HEAD' ? `the last commit of ${this.#branch ?? 'HEAD'}` : target)} with a name, such as a version number.`,
      initialFocus: name,
      body: [
        h('label', { class: 'field' }, 'Name', name),
        h('label', { class: 'field' }, 'Message', message),
        h('label', { class: 'check' }, push, remotes.length ? `Push it to ${remotes.includes('origin') ? 'origin' : remotes[0]}` : 'Push it (no remote configured)'),
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Create tag', primary: true, disabled: () => !name.value.trim(), value: () => ({ name: name.value.trim(), message: message.value.trim(), push: push.checked }) },
      ],
    });
    if (!request) return;
    const created = await this.#app.act(() => call('createTag', { name: request.name, target, message: request.message }), 'Tagged.');
    if (created && request.push) await this.#app.act(() => call('pushTag', { name: request.name, remote: remotes.includes('origin') ? 'origin' : remotes[0] }), 'Pushed.');
  }

  async tagsDialog() {
    const body = h('div', { class: 'tag-list' });
    let data;
    const load = async () => {
      try {
        data = await call('tags');
      } catch (error) {
        replace(body, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      const remote = data.remotes.includes('origin') ? 'origin' : data.remotes[0] ?? null;
      replace(
        body,
        data.tags.length
          ? data.tags.map((tag) =>
              h(
                'div',
                { class: 'tag-row' },
                icon('tag'),
                h(
                  'div',
                  { class: 'list-main' },
                  h('div', { class: 'list-title' }, h('span', { class: 'branch-name' }, tag.name), tag.annotated ? null : h('span', { class: 'tag', title: 'A plain name without a message' }, 'lightweight')),
                  h('div', { class: 'list-meta' }, h('span', { class: 'sha' }, tag.sha), h('span', {}, tag.message || tag.subject), tag.date ? h('span', {}, timeAgo(tag.date)) : null),
                ),
                remote
                  ? h('button', { type: 'button', class: 'btn small', title: `Push ${tag.name} to ${remote}`, onClick: async () => (await this.#app.act(() => call('pushTag', { name: tag.name, remote }), 'Pushed.')) && load() }, 'Push')
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn small ghost danger',
                    title: `Delete ${tag.name}`,
                    onClick: async () => {
                      const choice = await dialog({
                        title: `Delete tag “${tag.name}”?`,
                        description: remote ? `Delete it only here, or here and on ${remote}.` : 'The tag is removed from this repository.',
                        actions: [{ label: 'Cancel', value: () => null }, remote ? { label: `Here and on ${remote}`, kind: 'danger', value: () => 'both' } : null, { label: 'Delete here', primary: true, kind: 'danger filled', value: () => 'local' }].filter(Boolean),
                      });
                      if (!choice) return;
                      if (choice === 'both') await this.#app.act(() => call('deleteRemoteTag', { name: tag.name, remote }), 'Deleted on the remote.');
                      await this.#app.act(() => call('deleteTag', { name: tag.name }), 'Deleted.');
                      load();
                    },
                  },
                  icon('trash'),
                ),
              ),
            )
          : h('div', { class: 'empty-state small' }, icon('tag'), h('strong', {}, 'No tags yet'), 'Tags name a commit for good, usually a release such as v1.0.0.'),
      );
    };
    await load();
    await dialog({
      title: 'Tags',
      body,
      wide: true,
      initialFocus: null,
      actions: [
        { label: 'Push all tags', value: async () => (data?.remotes.length ? (await this.#app.act(() => call('pushTag', { remote: data.remotes.includes('origin') ? 'origin' : data.remotes[0] }), 'Pushed.'), undefined) : undefined), disabled: () => !data?.remotes.length || !data?.tags.length },
        { label: 'New tag…', value: async () => (await this.createTag(), load(), undefined) },
        { label: 'Close', primary: true, value: () => true },
      ],
    });
  }

  async remotesDialog() {
    const body = h('div', { class: 'tag-list' });
    const load = async () => {
      let remotes;
      try {
        remotes = await call('remotes');
      } catch (error) {
        replace(body, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      replace(
        body,
        remotes.length
          ? remotes.map((remote) =>
              h(
                'div',
                { class: 'tag-row' },
                icon('fetch'),
                h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, remote.name), h('div', { class: 'list-meta selectable' }, h('span', { class: 'mono' }, remote.fetchUrl ?? '—'), remote.pushUrl ? h('span', { class: 'mono' }, `push: ${remote.pushUrl}`) : null)),
                h('button', { type: 'button', class: 'btn small ghost', title: 'Change the address', onClick: async () => (await this.#remoteForm({ name: remote.name, url: remote.fetchUrl ?? '' })) && load() }, icon('edit')),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn small ghost danger',
                    title: `Remove ${remote.name}`,
                    onClick: async () => {
                      const ok = await confirm({ title: `Remove remote “${remote.name}”?`, description: 'Only the connection is removed from this repository, together with its remote branches here. Nothing on the server changes.', confirmLabel: 'Remove', danger: true });
                      if (ok && (await this.#app.act(() => call('removeRemote', { name: remote.name }), 'Removed.'))) load();
                    },
                  },
                  icon('trash'),
                ),
              ),
            )
          : h('div', { class: 'empty-state small' }, icon('fetch'), h('strong', {}, 'No remotes'), 'Add the address of the server copy, for example on GitHub, to push and pull.'),
      );
    };
    await load();
    await dialog({
      title: 'Remotes',
      description: 'The servers this repository pushes to and pulls from.',
      body,
      wide: true,
      initialFocus: null,
      actions: [
        { label: 'Add remote…', value: async () => ((await this.#remoteForm()) && load(), undefined) },
        { label: 'Close', primary: true, value: () => true },
      ],
    });
  }

  async #remoteForm(existing = null) {
    const name = h('input', { type: 'text', value: existing?.name ?? (this.#app.state?.repository.upstream ? '' : 'origin'), spellcheck: 'false', autocomplete: 'off' });
    const url = h('input', { type: 'text', value: existing?.url ?? '', placeholder: 'git@github.com:owner/repo.git or https://…', spellcheck: 'false', autocomplete: 'off' });
    const request = await dialog({
      title: existing ? `Edit “${existing.name}”` : 'Add remote',
      initialFocus: existing ? url : name,
      body: [h('label', { class: 'field' }, 'Name', name), h('label', { class: 'field' }, 'Address', url)],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: existing ? 'Save' : 'Add remote', primary: true, disabled: () => !name.value.trim() || !url.value.trim(), value: () => ({ name: name.value.trim(), url: url.value.trim() }) },
      ],
    });
    if (!request) return false;
    if (!existing) return this.#app.act(() => call('addRemote', request), 'Added.');
    let ok = true;
    if (request.name !== existing.name) ok = await this.#app.act(() => call('renameRemote', { from: existing.name, to: request.name }), 'Renamed.');
    if (ok && request.url !== existing.url) ok = await this.#app.act(() => call('setRemoteUrl', { name: request.name, url: request.url }), 'Saved.');
    return ok;
  }

  #dirtyNote() {
    const count = (this.#app.state?.files ?? []).length;
    return count ? h('div', { class: 'field-note' }, `You have ${plural(count, 'uncommitted change')}. If it touches the same files, Git stops and asks you to commit or stash first.`) : null;
  }

  async #mayConflict(task, success) {
    let result = null;
    const ok = await this.#app.act(async () => (result = await task()), success);
    if (result?.conflicts) await this.#app.show('changes');
    return ok ? result : null;
  }
}
