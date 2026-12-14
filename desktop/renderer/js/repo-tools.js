import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { codeEditor } from './repo-settings.js';
import { confirm, dialog, showError } from './ui.js';

const HOOK_STATES = { enabled: ['On', 'green'], disabled: ['Off', 'amber'], missing: ['Not created', ''] };
const SUBMODULE_TONES = { ok: 'green', uninitialized: '', moved: 'amber', conflict: 'red' };

const highlightScript = (line) => (/^\s*#/.test(line) ? [h('span', { class: 'hl-comment' }, line)] : [line]);
const size = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${bytes} B`);
const stat = (label, value, note = null) => h('div', { class: 'diag-stat' }, h('span', { class: 'diag-value' }, value), h('span', { class: 'diag-label' }, label), note ? h('span', { class: 'muted' }, note) : null);
const errorBanner = (error) => h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message));

export class RepoTools {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async hooks() {
    const body = h('div', { class: 'tool-list' }, h('div', { class: 'field-note' }, 'Reading hooks…'));
    const head = h('div', { class: 'tool-head' });
    const load = async () => {
      let list;
      try {
        list = await call('hooksList');
      } catch (error) {
        return replace(body, errorBanner(error));
      }
      replace(
        head,
        h('div', { class: 'field-note mono' }, icon('folder'), list.dir),
        list.configured ? h('div', { class: 'field-note' }, icon('info'), `Set by core.hooksPath = ${list.configured}.${list.shared ? ' This folder is inside the working tree, so hook changes are shared through commits.' : ''}`) : null,
        list.managed ? null : h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, list.reason)),
      );
      replace(
        body,
        list.hooks.map((hook) => {
          const [label, tone] = HOOK_STATES[hook.state];
          return h(
            'div',
            { class: 'tool-row' },
            h('div', { class: 'list-main' }, h('span', { class: 'list-title mono' }, hook.name), h('span', { class: 'list-meta' }, h('span', { class: `tag ${tone}` }, label), hook.state !== 'missing' ? h('span', { class: `tag ${hook.executable ? '' : 'amber'}` }, hook.executable ? 'executable' : 'not executable') : null, hook.state === 'enabled' ? h('span', { class: `tag ${hook.willRun ? 'accent' : 'amber'}` }, hook.willRun ? 'Git runs it' : 'Git skips it') : null, hook.problem ? h('span', { class: 'muted' }, hook.problem) : null)),
            list.managed && !hook.problem
              ? h(
                  'div',
                  { class: 'tool-actions' },
                  button(hook.state === 'missing' ? 'Create…' : 'Edit…', { small: true, kind: 'ghost', iconName: 'edit', onClick: () => this.#editHook(hook).then((changed) => changed && load()) }),
                  hook.state === 'enabled' ? button('Turn off…', { small: true, kind: 'ghost', title: 'Rename it so Git skips it; the contents are kept', onClick: () => this.#toggleHook(hook, false).then((changed) => changed && load()) }) : null,
                  hook.state === 'disabled' ? button('Turn on…', { small: true, kind: 'ghost', onClick: () => this.#toggleHook(hook, true).then((changed) => changed && load()) }) : null,
                  hook.state !== 'missing' && !hook.executable && list.platform !== 'win32' ? button('Make executable…', { small: true, kind: 'ghost', onClick: () => this.#executable(hook).then((changed) => changed && load()) }) : null,
                )
              : null,
          );
        }),
        list.others.length ? h('div', { class: 'field-note' }, icon('info'), `Other files in this folder, not managed here: ${list.others.join(', ')}`) : null,
      );
    };
    load();
    await dialog({
      title: 'Git hooks',
      description: 'Scripts Git runs at certain moments, such as before a commit or a push. git-workflow never runs them itself: Git does, as part of its normal commands. Turning a hook off renames it to <name>.disabled, so its contents are kept.',
      size: 'xl',
      body: [head, body],
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: null,
    });
  }

  async #editHook(hook, draft = null) {
    let file;
    try {
      file = await call('hookRead', { name: hook.name });
    } catch (error) {
      showError(error);
      return false;
    }
    const editor = codeEditor({ text: draft ?? file.text, label: hook.name, highlight: highlightScript });
    const choice = await dialog({
      title: file.exists ? `Edit ${hook.name}` : `Create ${hook.name}`,
      description: `${file.path}${file.state === 'disabled' ? ' (turned off)' : ''}. A hook runs with your permissions whenever Git reaches it; only save scripts you trust.`,
      size: 'xl',
      body: [editor.node, file.sample ? button('Start from Git’s sample', { small: true, kind: 'ghost', onClick: () => ((editor.value = file.sample), editor.area.dispatchEvent(new Event('input', { bubbles: true }))) }) : null],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save…', primary: true, disabled: () => editor.value === file.text && file.exists, value: () => 'save' },
      ],
    });
    if (choice !== 'save') return false;
    const ok = await confirm({ title: `Save the ${hook.name} hook?`, description: `${file.path} is ${file.exists ? 'overwritten' : 'created and made executable'}. ${file.state === 'disabled' ? 'It stays turned off until you turn it on.' : 'Git runs it from the next time it applies.'}`, confirmLabel: 'Save hook' });
    if (!ok) return this.#editHook(hook, editor.value);
    return this.#app.act(() => call('hookWrite', { name: hook.name, text: editor.value, hash: file.hash }), 'Hook saved.');
  }

  async #toggleHook(hook, enabled) {
    const ok = await confirm({
      title: enabled ? `Turn on ${hook.name}?` : `Turn off ${hook.name}?`,
      description: enabled ? `${hook.name}.disabled is renamed back to ${hook.name}, so Git runs it again.` : `${hook.name} is renamed to ${hook.name}.disabled, so Git skips it. Nothing is deleted.`,
      confirmLabel: enabled ? 'Turn on' : 'Turn off',
    });
    return ok && this.#app.act(() => call('hookSetEnabled', { name: hook.name, enabled }), enabled ? 'Hook turned on.' : 'Hook turned off.');
  }

  async #executable(hook) {
    const ok = await confirm({ title: `Make ${hook.name} executable?`, description: 'Git only runs hooks that are executable. After this, Git runs this script whenever the hook applies.', confirmLabel: 'Make executable' });
    return ok && this.#app.act(() => call('hookSetExecutable', { name: hook.name, executable: true }), 'Hook is executable.');
  }

  async submodules() {
    const body = h('div', { class: 'tool-list' }, h('div', { class: 'field-note' }, 'Reading submodules…'));
    let all = [];
    const run = async (method, args, success, confirmation) => {
      if (confirmation && !(await confirm(confirmation))) return;
      if (await this.#app.act(() => call(method, args), success)) load();
    };
    const toolbar = h(
      'div',
      { class: 'config-toolbar' },
      button('Add submodule…', { small: true, iconName: 'plus', onClick: () => this.#addSubmodule().then((changed) => changed && load()) }),
      button('Initialize all', { small: true, kind: 'ghost', title: 'Initialize and check out every submodule, including nested ones', onClick: () => run('submoduleInit', { recursive: true }, 'Submodules initialized.') }),
      button('Update all', { small: true, kind: 'ghost', title: 'Check out the recorded commit in every submodule, including nested ones', onClick: () => run('submoduleUpdate', { recursive: true }, 'Submodules updated.', { title: 'Update all submodules?', description: 'Each submodule is checked out at the commit this repository records, including nested ones. Commits you made inside a submodule stay in that submodule, but it is left on a detached HEAD.', confirmLabel: 'Update all' }) }),
      button('Sync addresses', { small: true, kind: 'ghost', title: 'Copy the addresses from .gitmodules into the repository settings', onClick: () => run('submoduleSync', { recursive: true }, 'Addresses synchronized.') }),
    );
    const load = async () => {
      let found;
      try {
        found = await call('submodules');
      } catch (error) {
        return replace(body, errorBanner(error));
      }
      all = found.submodules;
      replace(
        body,
        all.length
          ? all.map((entry) =>
              h(
                'div',
                { class: `tool-row${entry.nested ? ' nested' : ''}` },
                h(
                  'div',
                  { class: 'list-main' },
                  h('span', { class: 'list-title mono', title: entry.path }, entry.path),
                  h(
                    'span',
                    { class: 'list-meta' },
                    h('span', { class: `tag ${SUBMODULE_TONES[entry.state]}`, title: entry.label }, entry.label),
                    h('span', { class: 'sha' }, entry.sha.slice(0, 7)),
                    entry.describe ? h('span', {}, entry.describe) : null,
                    entry.changes ? h('span', { class: 'tag amber' }, plural(entry.changes, 'local change')) : null,
                    entry.branch ? h('span', { class: 'tag' }, `branch ${entry.branch}`) : null,
                    entry.url ? h('span', { class: 'mono muted', title: entry.configuredUrl && entry.configuredUrl !== entry.url ? `Settings use ${entry.configuredUrl}; sync to update` : entry.url }, entry.url) : null,
                    entry.configuredUrl && entry.configuredUrl !== entry.url ? h('span', { class: 'tag amber' }, 'address differs, sync to update') : null,
                  ),
                ),
                entry.nested
                  ? h('span', { class: 'muted' }, `inside ${entry.parent}`)
                  : h(
                      'div',
                      { class: 'tool-actions' },
                      entry.state === 'uninitialized'
                        ? button('Initialize', { small: true, kind: 'ghost', onClick: () => run('submoduleInit', { paths: [entry.path], recursive: true }, 'Submodule initialized.') })
                        : button('Update', { small: true, kind: 'ghost', onClick: () => run('submoduleUpdate', { paths: [entry.path], recursive: true }, 'Submodule updated.') }),
                      button('Sync', { small: true, kind: 'ghost', onClick: () => run('submoduleSync', { paths: [entry.path], recursive: true }, 'Address synchronized.') }),
                      entry.state !== 'uninitialized'
                        ? button('Deinitialize…', { small: true, kind: 'ghost', onClick: () => run('submoduleDeinit', { path: entry.path }, 'Submodule deinitialized.', { title: `Deinitialize ${entry.path}?`, description: 'Its files are removed from the working tree and Git stops updating it here. It stays part of the repository; initialize it again at any time. Git refuses if it has uncommitted changes.', confirmLabel: 'Deinitialize', danger: true }) })
                        : null,
                      button('Remove…', { small: true, kind: 'ghost danger', onClick: () => run('submoduleRemove', { path: entry.path }, 'Submodule removed.', { title: `Remove the submodule ${entry.path}?`, description: 'Its folder is removed and its entry is deleted from .gitmodules; commit the change to finish. Its Git data under .git/modules is kept. Refused if it has uncommitted changes.', confirmLabel: 'Remove submodule', danger: true }) }),
                    ),
              ),
            )
          : h('div', { class: 'field-note' }, icon('info'), 'This repository has no submodules.'),
      );
    };
    load();
    await dialog({
      title: 'Submodules',
      description: 'Other repositories included in this one at a fixed commit. Updating needs access to their addresses; local file addresses are blocked by Git unless protocol.file.allow is set.',
      size: 'xl',
      body: [toolbar, body],
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: null,
    });
  }

  async #addSubmodule() {
    const url = h('input', { type: 'text', placeholder: 'https://github.com/owner/repo.git', spellcheck: 'false', 'aria-label': 'Repository address' });
    const where = h('input', { type: 'text', placeholder: 'vendor/repo', spellcheck: 'false', 'aria-label': 'Folder' });
    const branch = h('input', { type: 'text', placeholder: 'optional', spellcheck: 'false', 'aria-label': 'Branch to follow' });
    url.addEventListener('input', () => {
      if (where.dataset.edited) return;
      const name = url.value.trim().replace(/\.git$/, '').split(/[/:]/).pop();
      where.value = name || '';
    });
    where.addEventListener('input', () => (where.dataset.edited = '1'));
    const result = await dialog({
      title: 'Add a submodule',
      description: 'Git clones the repository into the folder and records it in .gitmodules. Commit both to share the submodule.',
      wide: true,
      body: [h('label', { class: 'field' }, 'Repository address', url), h('label', { class: 'field' }, 'Folder in this repository', where), h('label', { class: 'field' }, 'Branch to follow', branch)],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Add submodule', primary: true, disabled: () => !url.value.trim() || !where.value.trim(), value: () => ({ url: url.value.trim(), path: where.value.trim(), branch: branch.value.trim() || null }) },
      ],
    });
    return result ? this.#app.act(() => call('submoduleAdd', result), 'Submodule added.') : false;
  }
  async lfs() {
    const body = h('div', { class: 'tool-stack' }, h('div', { class: 'field-note' }, 'Reading Git LFS…'));
    const run = async (method, args, success, confirmation) => {
      if (confirmation && !(await confirm(confirmation))) return;
      if (await this.#app.act(() => call(method, args), success)) load();
    };
    const load = async () => {
      let status;
      try {
        status = await call('lfsStatus');
      } catch (error) {
        return replace(body, errorBanner(error));
      }
      if (!status.installed) {
        return replace(body, h('div', { class: 'banner' }, icon('info'), h('span', { class: 'grow' }, 'Git LFS is not installed on this computer. Install it from git-lfs.com, then reopen this window. Until then, files stored with LFS appear as small pointer files.')));
      }
      const pattern = h('input', { type: 'text', placeholder: '*.psd', spellcheck: 'false', 'aria-label': 'Pattern to track' });
      replace(
        body,
        h('div', { class: 'diag-grid' }, stat('Version', status.version.replace(/^git-lfs\//, '').split(' ')[0]), stat('Files in LFS', String(status.filesTotal), status.missing ? `${status.missing} not downloaded` : 'all downloaded'), stat('Local LFS storage', size(status.storage.bytes), plural(status.storage.files, 'object'))),
        status.configured ? null : h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, 'Git LFS is not set up for this repository, so new matching files are committed as normal Git objects.'), button('Set up…', { small: true, onClick: () => run('lfsInstall', {}, 'Git LFS set up.', { title: 'Set up Git LFS for this repository?', description: 'Runs “git lfs install --local”: adds the LFS filter to this repository’s settings and installs its pre-push, post-checkout, post-commit and post-merge hooks. Existing hooks with other content are left alone and Git LFS reports it.', confirmLabel: 'Set up' }) })),
        h('div', { class: 'list-title' }, 'Tracked patterns'),
        h('div', { class: 'tool-list' }, status.patterns.length ? status.patterns.map((entry) => h('div', { class: 'tool-row' }, h('div', { class: 'list-main' }, h('span', { class: 'list-title mono' }, entry.pattern), h('span', { class: 'list-meta' }, `from ${entry.source}`)), button('Stop tracking…', { small: true, kind: 'ghost', onClick: () => run('lfsUntrack', { pattern: entry.pattern }, 'Pattern untracked.', { title: `Stop tracking ${entry.pattern} with LFS?`, description: 'The rule is removed from .gitattributes. Files already committed stay in LFS in the history; new versions are stored as normal Git objects.', confirmLabel: 'Stop tracking' }) }))) : h('div', { class: 'field-note' }, 'No patterns are tracked with LFS.')),
        h('div', { class: 'config-toolbar' }, pattern, button('Track with LFS…', { small: true, iconName: 'plus', onClick: () => pattern.value.trim() && run('lfsTrack', { pattern: pattern.value.trim() }, 'Pattern tracked.', { title: `Track ${pattern.value.trim()} with LFS?`, description: 'A rule is added to .gitattributes. From the next commit, matching files are stored in LFS. Files already in the history are not rewritten.', confirmLabel: 'Track' }) })),
        h('div', { class: 'list-title' }, `LFS files in this commit (${status.filesTotal})`),
        h('div', { class: 'tool-list short' }, status.files.length ? status.files.map((file) => h('div', { class: 'tool-row' }, h('span', { class: 'mono grow', title: file.path }, file.path), file.size ? h('span', { class: 'muted' }, file.size) : null, h('span', { class: `tag ${file.downloaded ? 'green' : 'amber'}` }, file.downloaded ? 'downloaded' : 'pointer only'))) : h('div', { class: 'field-note' }, 'No files in this commit are stored with LFS. Everything else is a normal Git object.')),
        h('div', { class: 'config-toolbar' }, button('Download', { small: true, kind: 'ghost', iconName: 'fetch', title: 'git lfs fetch', onClick: () => run('lfsFetch', {}, 'LFS files downloaded.') }), button('Download and check out', { small: true, kind: 'ghost', iconName: 'pull', title: 'git lfs pull', onClick: () => run('lfsPull', {}, 'LFS files checked out.') }), button('Upload…', { small: true, kind: 'ghost', iconName: 'push', title: 'git lfs push', onClick: () => run('lfsPush', {}, 'LFS files uploaded.', { title: 'Upload LFS files?', description: 'Uploads the LFS files of the current branch to its remote. Git commits are not pushed.', confirmLabel: 'Upload' }) })),
      );
    };
    load();
    await dialog({ title: 'Git LFS', description: 'Large File Storage keeps big files outside Git’s history and downloads them when needed.', size: 'xl', body, actions: [{ label: 'Close', value: () => null }], initialFocus: null });
  }

  async diagnostics() {
    const body = h('div', { class: 'tool-stack' }, h('div', { class: 'field-note' }, 'Measuring the repository…'));
    const checks = h('div', { class: 'tool-stack' });
    const load = async () => {
      let summary;
      try {
        summary = await call('diagnostics');
      } catch (error) {
        return replace(body, errorBanner(error));
      }
      const { objects } = summary;
      replace(
        body,
        h('div', { class: 'diag-grid' },
          stat('Size of .git', size(summary.metadata.bytes), plural(summary.metadata.files, 'file')),
          stat('Loose objects', String(objects.looseObjects), `${size(objects.looseBytes)} on disk`),
          stat('Packed objects', String(objects.packedObjects), `${plural(objects.packs, 'pack')}, ${size(objects.packBytes)}`),
          stat('References', String(summary.refs.total), `${summary.refs.branches} branches, ${summary.refs.remote} remote, ${summary.refs.tags} tags`),
        ),
        objects.garbage ? h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, `${plural(objects.garbage, 'garbage file')} (${size(objects.garbageBytes)}) in the object folder.`)) : null,
        summary.goneUpstreams.length ? h('div', { class: 'field-note' }, icon('info'), `Branches whose remote branch is gone: ${summary.goneUpstreams.map((entry) => `${entry.branch} (${entry.upstream})`).join(', ')}. Delete them from the branch list if you no longer need them.`) : null,
        h('div', { class: 'field-note mono' }, icon('folder'), summary.gitDir),
      );
    };
    const fsck = async () => {
      replace(checks, h('div', { class: 'field-note' }, 'Checking every object… this can take a while on big repositories.'));
      let result;
      try {
        result = await call('diagnosticsFsck');
      } catch (error) {
        return replace(checks, errorBanner(error));
      }
      const counts = Object.entries(result.counts);
      replace(
        checks,
        h('div', { class: `banner ${result.ok ? 'ok' : 'error'}` }, icon(result.ok ? 'check' : 'alert'), h('span', { class: 'grow' }, result.ok ? 'No integrity problems found.' : `Git reported ${plural(result.problemsTotal, 'problem')}.`)),
        result.problems.length ? h('pre', { class: 'diag-output' }, result.problems.join('\n')) : null,
        counts.length ? h('div', { class: 'field-note' }, icon('info'), `Unreachable objects, kept until Git cleans up: ${counts.map(([kind, count]) => `${count} ${kind.replace(/^(dangling|unreachable) /, '')}${count === 1 ? '' : 's'}`).join(', ')}. They can still be recovered until then.`) : null,
      );
    };
    const stale = async () => {
      replace(checks, h('div', { class: 'field-note' }, 'Asking the remotes which branches still exist…'));
      let result;
      try {
        result = await call('diagnosticsStaleRefs');
      } catch (error) {
        return replace(checks, errorBanner(error));
      }
      const byRemote = Object.groupBy ? Object.groupBy(result.stale, (entry) => entry.remote) : result.stale.reduce((all, entry) => ((all[entry.remote] ??= []).push(entry), all), {});
      replace(
        checks,
        result.errors.map((entry) => h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `${entry.remote}: ${entry.message}`))),
        result.stale.length
          ? Object.entries(byRemote).map(([remote, entries]) =>
              h('div', { class: 'banner' }, icon('info'), h('span', { class: 'grow' }, `${remote}: ${entries.map((entry) => entry.ref).join(', ')} no longer exist on the remote.`), button('Clean up…', { small: true, onClick: async () => {
                if (!(await confirm({ title: `Remove stale branches of ${remote}?`, description: `Runs “git remote prune ${remote}”, which removes ${plural(entries.length, 'remote-tracking branch', 'remote-tracking branches')}. Your own branches are not touched.`, confirmLabel: 'Clean up' }))) return;
                if (await this.#app.act(() => call('diagnosticsPrune', { remote }), 'Stale branches removed.')) stale().then(load);
              } })),
            )
          : result.errors.length ? null : h('div', { class: 'banner ok' }, icon('check'), h('span', { class: 'grow' }, 'No stale remote-tracking branches.')),
      );
    };
    const gc = async () => {
      const ok = await confirm({ title: 'Clean up and compress the repository?', description: 'Runs “git gc”: packs loose objects and removes unreachable objects older than the grace period (two weeks unless gc.pruneExpire says otherwise), along with expired reflog entries. Commits you might still recover from the last two weeks are kept. This can take a while.', confirmLabel: 'Run cleanup', danger: true });
      if (!ok) return;
      const result = await this.#app.act(() => call('diagnosticsGc'), 'Repository cleaned up.');
      if (result) load();
    };
    load();
    await dialog({
      title: 'Repository diagnostics',
      description: 'Size, object counts and health of this repository. Nothing is changed unless you choose a cleanup and confirm it.',
      size: 'xl',
      body: [body, h('div', { class: 'config-toolbar' }, button('Check integrity', { small: true, kind: 'ghost', iconName: 'check', onClick: fsck }), button('Find stale branches', { small: true, kind: 'ghost', iconName: 'search', onClick: stale }), button('Clean up (git gc)…', { small: true, kind: 'ghost', iconName: 'trash', onClick: gc })), checks],
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: null,
    });
  }

  async backup() {
    let kind = 'full';
    let parent = null;
    const where = h('div', { class: 'field-note mono' }, 'No folder chosen');
    const kinds = h('div', { class: 'segmented' });
    const note = h('div', { class: 'field-note' });
    const paint = () => {
      replace(kinds, [['full', 'Full copy'], ['bare', 'Bare (history only)']].map(([value, label]) => h('button', { type: 'button', class: kind === value ? 'active' : '', onClick: () => ((kind = value), paint()) }, label)));
      note.textContent = kind === 'full' ? 'Copies the whole folder: working files, uncommitted changes, stashes, settings and hooks.' : 'A mirror of every branch, tag and reference (git clone --mirror). Uncommitted changes, stashes and settings are not included.';
    };
    paint();
    const choice = await dialog({
      title: 'Back up repository',
      description: 'The backup goes into a new folder with the date in its name, so nothing existing is overwritten. It is checked with git fsck afterwards.',
      wide: true,
      body: [kinds, note, h('div', { class: 'config-toolbar' }, button('Choose folder…', { small: true, iconName: 'folder', onClick: async () => {
        const chosen = await call('backup.chooseFolder', { purpose: 'save', current: parent }).catch((error) => (showError(error), null));
        if (chosen) (parent = chosen), (where.textContent = chosen);
      } }), where)],
      actions: [
        { label: 'Restore a backup…', value: () => 'restore' },
        { label: 'Cancel', value: () => null },
        { label: 'Back up', primary: true, disabled: () => !parent, value: () => 'backup' },
      ],
    });
    if (choice === 'restore') return this.restore();
    if (choice !== 'backup') return;
    let created = null;
    const ok = await this.#app.act(async () => {
      const result = await call('backupCreate', { kind, parent });
      created = result.backup;
      return result;
    }, 'Backup saved.');
    if (ok && created && !created.verification.ok) showError(new Error(`The backup at ${created.path} did not pass its check: ${[...created.verification.problems, ...created.verification.missingRefs].slice(0, 5).join('; ')}`));
  }

  async restore() {
    const source = await call('backup.chooseFolder', { purpose: 'source' }).catch((error) => (showError(error), null));
    if (!source) return;
    let backup;
    try {
      backup = await call('backupInspect', { path: source });
    } catch (error) {
      return showError(error);
    }
    let parent = null;
    const where = h('div', { class: 'field-note mono' }, 'No folder chosen');
    const name = h('input', { type: 'text', value: source.split(/[\\/]/).pop().replace(/\.git$/, '').replace(/-backup-\d{8}-\d{6}$/, '-restored'), spellcheck: 'false', 'aria-label': 'Folder name' });
    const result = await dialog({
      title: 'Restore a backup',
      description: `${source} is a ${backup.kind === 'full' ? 'full copy' : 'bare backup'} with ${plural(backup.verification.refs, 'branch or tag', 'branches and tags')}. It is restored into a new folder; existing repositories are never overwritten.`,
      wide: true,
      body: [
        h('div', { class: `banner ${backup.verification.ok ? 'ok' : 'error'}` }, icon(backup.verification.ok ? 'check' : 'alert'), h('span', { class: 'grow' }, backup.verification.ok ? 'The backup passed its integrity check.' : `The backup failed its integrity check and cannot be restored: ${backup.verification.problems.slice(0, 3).join('; ')}`)),
        h('div', { class: 'config-toolbar' }, button('Choose where…', { small: true, iconName: 'folder', onClick: async () => {
          const chosen = await call('backup.chooseFolder', { purpose: 'restore' }).catch((error) => (showError(error), null));
          if (chosen) (parent = chosen), (where.textContent = chosen);
        } }), where),
        h('label', { class: 'field' }, 'New folder name', name),
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Restore', primary: true, disabled: () => !backup.verification.ok || !parent || !name.value.trim(), value: () => ({ source, parent, name: name.value.trim() }) },
      ],
    });
    if (!result) return;
    let restored = null;
    const ok = await this.#app.act(async () => {
      const response = await call('backupRestore', result);
      restored = response.restored;
      return response;
    }, 'Backup restored.');
    if (ok && restored && (await confirm({ title: 'Open the restored repository?', description: restored.path, confirmLabel: 'Open' }))) this.#app.openRepository(restored.path);
  }
}
