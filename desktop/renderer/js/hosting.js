import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog, showError, toast } from './ui.js';

const STATE_TONES = { open: 'green', closed: 'red', merged: 'violet', success: 'green', failure: 'red', pending: 'amber', none: '' };
const CI_LABELS = { success: 'Passing', failure: 'Failing', pending: 'Running', none: 'No checks' };
const when = (value) => (value ? new Date(value).toLocaleString() : '');
const banner = (error) => h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message));
const text = (value) => h('div', { class: 'remote-text' }, value?.trim() ? value : h('span', { class: 'muted' }, 'No description.'));

function runTone(run) {
  if (run.status !== 'completed') return ['amber', run.status.replace('_', ' ')];
  if (['success', 'neutral', 'skipped'].includes(run.conclusion)) return ['green', run.conclusion];
  return ['red', run.conclusion ?? 'failed'];
}

export class Hosting {
  #app;

  constructor(app) {
    this.#app = app;
  }

  #hosted(action, args = {}) {
    return call('hosting.call', { action, args });
  }

  #open(url) {
    if (url) call('github.open', { url }).catch(showError);
  }

  async #info() {
    try {
      const info = await call('hosting.info');
      if (!info.target) throw new Error('This repository has no remote.');
      if (!info.target.provider) throw new Error(`The remote ${info.target.remote} (${info.target.url}) is not on GitHub.`);
      if (!info.target.supported) throw new Error(`This repository is on ${info.target.providerName}. Only GitHub is supported so far.`);
      if (!info.linked) throw new Error('Link your GitHub account first, in Account Settings.');
      return info;
    } catch (error) {
      showError(error);
      return null;
    }
  }

  #listDialog({ title, description, filters, load, row, toolbar = [] }) {
    const list = h('div', { class: 'tool-list' }, h('div', { class: 'field-note' }, 'Loading from GitHub…'));
    const refresh = async () => {
      replace(list, h('div', { class: 'field-note' }, 'Loading from GitHub…'));
      try {
        const items = await load();
        replace(list, items.length ? items.map((item) => row(item, refresh)) : h('div', { class: 'field-note' }, 'Nothing here.'));
      } catch (error) {
        replace(list, banner(error));
      }
    };
    refresh();
    return dialog({ title, description, size: 'xl', body: [h('div', { class: 'config-toolbar' }, filters?.(refresh), ...toolbar.map((make) => make(refresh))), list], actions: [{ label: 'Close', primary: true, value: () => true }], initialFocus: null });
  }

  #segmented(options, initial, onChange) {
    let value = initial;
    const node = h('div', { class: 'segmented' });
    const paint = () => replace(node, options.map(([key, label]) => h('button', { type: 'button', class: value === key ? 'active' : '', onClick: () => ((value = key), paint(), onChange(key)) }, label)));
    paint();
    return node;
  }

  async pulls() {
    const info = await this.#info();
    if (!info) return;
    let state = 'open';
    await this.#listDialog({
      title: `Pull requests · ${info.target.owner}/${info.target.repo}`,
      filters: (refresh) => this.#segmented([['open', 'Open'], ['closed', 'Closed'], ['all', 'All']], state, (value) => ((state = value), refresh())),
      toolbar: [(refresh) => button('New pull request…', { small: true, iconName: 'plus', onClick: () => this.#createPull(info).then((created) => created && refresh()) })],
      load: () => this.#hosted('pulls', { state }),
      row: (pull, refresh) =>
        h(
          'button',
          { type: 'button', class: 'tool-row commit-row', onClick: () => this.#pull(pull.number).then((changed) => changed && refresh()) },
          h('span', { class: `tag ${STATE_TONES[pull.state]}` }, pull.draft && pull.state === 'open' ? 'draft' : pull.state),
          h('span', { class: 'sha' }, `#${pull.number}`),
          h('span', { class: 'grow commit-subject' }, pull.title),
          h('span', { class: 'muted mono' }, `${pull.head} → ${pull.base}`),
          h('span', { class: 'muted' }, pull.author ?? ''),
        ),
    });
  }

  async #pull(number) {
    let pull;
    try {
      pull = await this.#hosted('pull', { number });
    } catch (error) {
      showError(error);
      return false;
    }
    const meta = h(
      'div',
      { class: 'list-meta' },
      h('span', { class: `tag ${STATE_TONES[pull.state]}` }, pull.draft && pull.state === 'open' ? 'draft' : pull.state),
      h('span', { class: `tag ${STATE_TONES[pull.ci.state]}` }, `CI: ${CI_LABELS[pull.ci.state]}`),
      h('span', { class: 'mono' }, `${pull.head} → ${pull.base}`),
      h('span', {}, `${plural(pull.commits, 'commit')}, ${plural(pull.changedFiles, 'file')}, +${pull.additions} −${pull.deletions}`),
      pull.author ? h('span', {}, `by ${pull.author}`) : null,
    );
    const reviews = pull.reviews.length ? h('div', { class: 'list-meta' }, 'Reviews:', pull.reviews.map((review) => h('span', { class: `tag ${review.state === 'APPROVED' ? 'green' : review.state === 'CHANGES_REQUESTED' ? 'red' : ''}` }, `${review.author}: ${review.state.toLowerCase().replace('_', ' ')}`))) : null;
    const comments = pull.comments.map((comment) => h('div', { class: 'remote-comment' }, h('div', { class: 'list-meta' }, h('strong', {}, comment.author ?? 'someone'), when(comment.created)), text(comment.body)));
    const choice = await dialog({
      title: `#${pull.number} ${pull.title}`,
      size: 'xl',
      body: [meta, reviews, text(pull.body), pull.ci.checks.length ? h('div', { class: 'list-meta' }, pull.ci.checks.map((run) => h('span', { class: `tag ${runTone(run)[0]}` }, run.name))) : null, comments.length ? h('div', { class: 'tool-stack' }, h('div', { class: 'list-title' }, plural(comments.length, 'comment')), comments) : null],
      actions: [
        { label: 'Open on GitHub', value: () => (this.#open(pull.url), undefined) },
        { label: 'Comment…', value: () => 'comment' },
        pull.state === 'open' && !pull.draft ? { label: 'Merge…', value: () => 'merge' } : null,
        { label: 'Close', primary: true, value: () => null },
      ].filter(Boolean),
    });
    if (choice === 'comment') return (await this.#comment(pull.number)) || false;
    if (choice === 'merge') return this.#merge(pull);
    return false;
  }

  async #merge(pull) {
    const method = h('select', {}, [['merge', 'Create a merge commit'], ['squash', 'Squash and merge'], ['rebase', 'Rebase and merge']].map(([value, label]) => h('option', { value }, label)));
    const warnings = [pull.ci.state === 'failure' ? 'Checks are failing.' : null, pull.ci.state === 'pending' ? 'Checks are still running.' : null, pull.mergeable === false ? 'GitHub reports conflicts.' : null, pull.reviews.some((review) => review.state === 'CHANGES_REQUESTED') ? 'A reviewer requested changes.' : null].filter(Boolean);
    const chosen = await dialog({
      title: `Merge #${pull.number} into ${pull.base}?`,
      description: `This changes ${pull.base} on GitHub for everyone and cannot be undone from here. Only the reviewed head (${pull.headSha.slice(0, 7)}) is merged; if someone pushed since, GitHub refuses.`,
      body: [warnings.length ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, warnings.join(' '))) : null, h('label', { class: 'field' }, 'Method', method)],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Merge', primary: true, kind: 'danger filled', value: () => method.value },
      ],
    });
    if (!chosen) return false;
    try {
      const result = await this.#hosted('mergePull', { number: pull.number, method: chosen, sha: pull.headSha });
      toast(result.merged ? 'success' : 'error', result.merged ? `Merged #${pull.number}.` : result.message || 'GitHub did not merge it.');
      return result.merged;
    } catch (error) {
      showError(error);
      return false;
    }
  }

  async #comment(number) {
    const body = h('textarea', { rows: 6, placeholder: 'Write a comment' });
    const value = await dialog({ title: `Comment on #${number}`, description: 'Posted on GitHub under your account, visible to everyone who can see the repository.', wide: true, body, actions: [{ label: 'Cancel', value: () => null }, { label: 'Post comment', primary: true, disabled: () => !body.value.trim(), value: () => body.value }] });
    if (!value) return false;
    try {
      await this.#hosted('comment', { number, body: value });
      toast('success', 'Comment posted.');
      return true;
    } catch (error) {
      showError(error);
      return false;
    }
  }

  async #createPull(info) {
    const branch = info.target.branch ?? '';
    const subject = (await call('lastCommit').catch(() => null))?.subject ?? '';
    const title = h('input', { type: 'text', value: subject });
    const head = h('input', { type: 'text', value: branch, spellcheck: 'false' });
    const base = h('input', { type: 'text', value: 'main', spellcheck: 'false' });
    const body = h('textarea', { rows: 8, placeholder: 'What does this change, and why?' });
    const draft = h('input', { type: 'checkbox' });
    const result = await dialog({
      title: 'New pull request',
      description: `Opens a pull request on ${info.target.owner}/${info.target.repo}. The branch must already be pushed.`,
      wide: true,
      body: [h('label', { class: 'field' }, 'Title', title), h('label', { class: 'field' }, 'Branch to merge', head), h('label', { class: 'field' }, 'Into', base), h('label', { class: 'field' }, 'Description', body), h('label', { class: 'check-row' }, draft, h('span', {}, 'Open as a draft'))],
      actions: [{ label: 'Cancel', value: () => null }, { label: 'Create pull request', primary: true, disabled: () => !title.value.trim() || !head.value.trim() || !base.value.trim(), value: () => ({ title: title.value, head: head.value, base: base.value, body: body.value, draft: draft.checked }) }],
    });
    if (!result) return false;
    try {
      const created = await this.#hosted('createPull', result);
      toast('success', `Opened #${created.number}.`);
      return true;
    } catch (error) {
      showError(error);
      return false;
    }
  }

  async issues() {
    const info = await this.#info();
    if (!info) return;
    let state = 'open';
    let mine = false;
    await this.#listDialog({
      title: `Issues · ${info.target.owner}/${info.target.repo}`,
      filters: (refresh) => h('div', { class: 'config-toolbar' }, this.#segmented([['open', 'Open'], ['closed', 'Closed'], ['all', 'All']], state, (value) => ((state = value), refresh())), h('label', { class: 'check-row' }, h('input', { type: 'checkbox', onChange: (event) => ((mine = event.target.checked), refresh()) }), h('span', {}, `Assigned to ${info.login ?? 'me'}`))),
      toolbar: [(refresh) => button('New issue…', { small: true, iconName: 'plus', onClick: () => this.#createIssue().then((created) => created && refresh()) })],
      load: () => this.#hosted('issues', { state, mine }),
      row: (issue, refresh) =>
        h(
          'button',
          { type: 'button', class: 'tool-row commit-row', onClick: () => this.#issue(issue.number).then((changed) => changed && refresh()) },
          h('span', { class: `tag ${STATE_TONES[issue.state]}` }, issue.state),
          h('span', { class: 'sha' }, `#${issue.number}`),
          h('span', { class: 'grow commit-subject' }, issue.title),
          issue.labels.map((label) => h('span', { class: 'tag' }, label)),
          issue.comments ? h('span', { class: 'muted' }, plural(issue.comments, 'comment')) : null,
        ),
    });
  }

  async #issue(number) {
    let issue;
    try {
      issue = await this.#hosted('issue', { number });
    } catch (error) {
      showError(error);
      return false;
    }
    const choice = await dialog({
      title: `#${issue.number} ${issue.title}`,
      size: 'xl',
      body: [h('div', { class: 'list-meta' }, h('span', { class: `tag ${STATE_TONES[issue.state]}` }, issue.state), issue.author ? h('span', {}, `by ${issue.author}`) : null, issue.assignees.length ? h('span', {}, `assigned to ${issue.assignees.join(', ')}`) : null, issue.labels.map((label) => h('span', { class: 'tag' }, label))), text(issue.body), issue.comments.map((comment) => h('div', { class: 'remote-comment' }, h('div', { class: 'list-meta' }, h('strong', {}, comment.author ?? 'someone'), when(comment.created)), text(comment.body)))],
      actions: [
        { label: 'Open on GitHub', value: () => (this.#open(issue.url), undefined) },
        { label: 'Comment…', value: () => 'comment' },
        { label: issue.state === 'open' ? 'Close issue…' : 'Reopen…', value: () => 'state' },
        { label: 'Close', primary: true, value: () => null },
      ],
    });
    if (choice === 'comment') return this.#comment(issue.number);
    if (choice === 'state') {
      const next = issue.state === 'open' ? 'closed' : 'open';
      if (!(await confirm({ title: next === 'closed' ? `Close #${issue.number}?` : `Reopen #${issue.number}?`, description: 'Changes the issue on GitHub for everyone.', confirmLabel: next === 'closed' ? 'Close issue' : 'Reopen' }))) return false;
      try {
        await this.#hosted('setIssueState', { number: issue.number, state: next });
        toast('success', next === 'closed' ? 'Issue closed.' : 'Issue reopened.');
        return true;
      } catch (error) {
        showError(error);
      }
    }
    return false;
  }

  async #createIssue() {
    const title = h('input', { type: 'text' });
    const body = h('textarea', { rows: 8, placeholder: 'What happened, and what did you expect?' });
    const result = await dialog({ title: 'New issue', description: 'Created on GitHub under your account.', wide: true, body: [h('label', { class: 'field' }, 'Title', title), h('label', { class: 'field' }, 'Description', body)], actions: [{ label: 'Cancel', value: () => null }, { label: 'Create issue', primary: true, disabled: () => !title.value.trim(), value: () => ({ title: title.value, body: body.value }) }] });
    if (!result) return false;
    try {
      const created = await this.#hosted('createIssue', result);
      toast('success', `Created #${created.number}.`);
      return true;
    } catch (error) {
      showError(error);
      return false;
    }
  }

  async ci() {
    const info = await this.#info();
    if (!info) return;
    const head = h('div', { class: 'tool-stack' }, h('div', { class: 'field-note' }, 'Loading…'));
    const runs = h('div', { class: 'tool-list' }, h('div', { class: 'field-note' }, 'Loading…'));
    const load = async () => {
      if (info.head) {
        try {
          const status = await this.#hosted('status', { ref: info.head });
          replace(
            head,
            h('div', { class: `banner ${status.state === 'success' ? 'ok' : status.state === 'failure' ? 'error' : ''}` }, icon(status.state === 'success' ? 'check' : status.state === 'failure' ? 'alert' : 'info'), h('span', { class: 'grow' }, `Current commit ${info.head.slice(0, 7)}: ${CI_LABELS[status.state]}`)),
            [...status.checks.map((run) => ({ name: run.name, tone: runTone(run), url: run.url })), ...status.statuses.map((entry) => ({ name: entry.name, tone: [STATE_TONES[entry.state] ?? 'red', entry.state], url: entry.url }))].map((entry) => h('div', { class: 'tool-row' }, h('span', { class: 'grow' }, entry.name), h('span', { class: `tag ${entry.tone[0]}` }, entry.tone[1]), entry.url ? button('Open', { small: true, kind: 'ghost', onClick: () => this.#open(entry.url) }) : null)),
          );
        } catch (error) {
          replace(head, h('div', { class: 'field-note' }, icon('info'), `No CI results for ${info.head.slice(0, 7)}: ${error.message} It may not be pushed yet.`));
        }
      }
      try {
        const list = await this.#hosted('workflowRuns', { branch: info.target.branch });
        replace(
          runs,
          list.length
            ? list.map((run) => {
                const [tone, label] = runTone(run);
                return h('div', { class: 'tool-row' }, h('span', { class: `tag ${tone}` }, label), h('span', { class: 'grow commit-subject' }, `${run.name}: ${run.title}`), h('span', { class: 'muted' }, `${run.event} · ${when(run.created)}`), run.status === 'completed' && !['success', 'skipped', 'neutral'].includes(run.conclusion) ? button('Re-run failed…', { small: true, kind: 'ghost', onClick: () => this.#rerun(run).then((started) => started && load()) }) : null, button('Open', { small: true, kind: 'ghost', onClick: () => this.#open(run.url) }));
              })
            : h('div', { class: 'field-note' }, `No workflow runs for ${info.target.branch ?? 'this branch'}.`),
        );
      } catch (error) {
        replace(runs, banner(error));
      }
    };
    load();
    await dialog({ title: `CI status · ${info.target.branch ?? 'detached HEAD'}`, description: 'Checks for the current commit and the latest GitHub Actions runs of this branch.', size: 'xl', body: [head, h('div', { class: 'list-title' }, 'Workflow runs'), runs], actions: [{ label: 'Refresh', value: () => (load(), undefined) }, { label: 'Close', primary: true, value: () => true }], initialFocus: null });
  }

  async #rerun(run) {
    if (!(await confirm({ title: `Re-run the failed jobs of “${run.name}”?`, description: 'Starts the failed jobs again on GitHub Actions; this uses your Actions minutes.', confirmLabel: 'Re-run' }))) return false;
    try {
      await this.#hosted('rerunFailed', { id: run.id });
      toast('success', 'Re-run started.');
      return true;
    } catch (error) {
      showError(error);
      return false;
    }
  }

  async releases() {
    const info = await this.#info();
    if (!info) return;
    await this.#listDialog({
      title: `Releases · ${info.target.owner}/${info.target.repo}`,
      toolbar: [(refresh) => button('New release…', { small: true, iconName: 'plus', onClick: () => this.#createRelease(info).then((created) => created && refresh()) })],
      load: () => this.#hosted('releases'),
      row: (release) => h('div', { class: 'tool-row' }, h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, release.name), h('span', { class: 'list-meta' }, h('span', { class: 'tag mono' }, release.tag), release.draft ? h('span', { class: 'tag amber' }, 'draft') : null, release.prerelease ? h('span', { class: 'tag violet' }, 'pre-release') : null, h('span', {}, when(release.published ?? release.created)), release.assets.length ? h('span', {}, plural(release.assets.length, 'asset')) : null)), button('Open', { small: true, kind: 'ghost', onClick: () => this.#open(release.url) })),
    });
  }

  async #createRelease(info) {
    const tag = h('input', { type: 'text', placeholder: 'v1.2.0', spellcheck: 'false' });
    const target = h('input', { type: 'text', value: info.target.branch ?? 'main', spellcheck: 'false' });
    const name = h('input', { type: 'text', placeholder: 'Same as the tag' });
    const notes = h('textarea', { rows: 10 });
    const draft = h('input', { type: 'checkbox', checked: true });
    const prerelease = h('input', { type: 'checkbox' });
    const generate = button('Generate notes from GitHub', { small: true, kind: 'ghost', onClick: async () => {
      if (!tag.value.trim()) return toast('error', 'Enter the tag first.');
      try {
        const generated = await this.#hosted('generateNotes', { tag: tag.value, target: target.value });
        notes.value = generated.body;
        if (!name.value.trim()) name.value = generated.name;
      } catch (error) {
        showError(error);
      }
    } });
    const result = await dialog({
      title: 'New release',
      description: 'If the tag does not exist yet, GitHub creates it at the branch or commit you name when the release is published.',
      wide: true,
      body: [h('label', { class: 'field' }, 'Tag', tag), h('label', { class: 'field' }, 'From branch or commit', target), h('label', { class: 'field' }, 'Name', name), h('label', { class: 'field' }, 'Notes', notes), generate, h('label', { class: 'check-row' }, draft, h('span', {}, 'Save as a draft (not visible to others yet)')), h('label', { class: 'check-row' }, prerelease, h('span', {}, 'Mark as a pre-release'))],
      actions: [{ label: 'Cancel', value: () => null }, { label: 'Create release', primary: true, disabled: () => !tag.value.trim() || !target.value.trim(), value: () => ({ tag: tag.value, target: target.value, name: name.value || tag.value, body: notes.value, draft: draft.checked, prerelease: prerelease.checked }) }],
    });
    if (!result) return false;
    if (!result.draft && !(await confirm({ title: `Publish ${result.tag}?`, description: 'The release is public to everyone who can see the repository, and the tag is created on GitHub if needed. Watchers are notified.', confirmLabel: 'Publish release' }))) return false;
    try {
      const created = await this.#hosted('createRelease', result);
      toast('success', created.draft ? `Saved draft release ${created.tag}.` : `Published ${created.tag}.`);
      return true;
    } catch (error) {
      showError(error);
      return false;
    }
  }

  async notifications() {
    let all = false;
    const load = () => call('github.notifications', { all });
    await this.#listDialog({
      title: 'GitHub notifications',
      description: 'For your whole GitHub account, not only this repository.',
      filters: (refresh) => this.#segmented([['unread', 'Unread'], ['all', 'All']], 'unread', (value) => ((all = value === 'all'), refresh())),
      load,
      row: (entry, refresh) =>
        h(
          'div',
          { class: 'tool-row' },
          h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, entry.title), h('span', { class: 'list-meta' }, entry.unread ? h('span', { class: 'tag accent' }, 'unread') : null, h('span', { class: 'tag' }, entry.type ?? 'update'), h('span', {}, entry.repository ?? ''), h('span', { class: 'muted' }, `${entry.reason?.replace(/_/g, ' ') ?? ''} · ${when(entry.updated)}`))),
          h('div', { class: 'tool-actions' }, entry.url ? button('Open', { small: true, kind: 'ghost', onClick: () => this.#open(entry.url) }) : null, entry.unread ? button('Mark read', { small: true, kind: 'ghost', onClick: () => call('github.markRead', { id: entry.id }).then(refresh, showError) }) : null),
        ),
    });
  }
}
