import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { codeEditor } from './repo-settings.js';
import { confirm, dialog, showError } from './ui.js';

const HOOK_STATES = { enabled: ['On', 'green'], disabled: ['Off', 'amber'], missing: ['Not created', ''] };
const SUBMODULE_TONES = { ok: 'green', uninitialized: '', moved: 'amber', conflict: 'red' };

const highlightScript = (line) => (/^\s*#/.test(line) ? [h('span', { class: 'hl-comment' }, line)] : [line]);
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
}
