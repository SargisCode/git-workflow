import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { dialog } from './ui.js';

const when = (value) => {
  const date = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
};

function commitCard(commit, label) {
  return h(
    'div',
    { class: 'bisect-commit' },
    label ? h('div', { class: 'list-meta' }, label) : null,
    h('div', { class: 'bisect-commit-title' }, h('span', { class: 'mono' }, commit.short), h('span', { class: 'grow' }, commit.subject)),
    h('div', { class: 'list-meta' }, [commit.author, when(commit.date)].filter(Boolean).join(' · ')),
  );
}

export class BisectDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open({ good = null, bad = null } = {}) {
    const body = h('div', { class: 'bisect' });
    let status = null;
    let commits = [];
    let busy = false;
    const run = async (task, success) => {
      if (busy) return;
      busy = true;
      try {
        await this.#app.act(task, success);
      } finally {
        busy = false;
        await load();
      }
    };
    const startForm = () => {
      const option = (commit, picked) => h('option', { value: commit.sha, selected: picked || undefined }, `${commit.short}  ${commit.subject}`);
      const badSelect = h('select', {}, commits.map((commit, index) => option(commit, bad ? commit.sha === bad : index === 0)));
      const goodSelect = h('select', {}, commits.map((commit, index) => option(commit, good ? commit.sha === good : index === commits.length - 1)));
      return h(
        'div',
        { class: 'bisect-start' },
        h('p', { class: 'list-meta' }, 'Bisect finds the commit that introduced a problem. Pick a commit where the problem exists and an older one where it did not. Git then checks out commits in between, and you mark each one good or bad until the first bad commit is found. Your branch is not changed, and ending the bisect brings you back.'),
        h('label', { class: 'input-row' }, h('span', {}, 'Bad: the problem is there'), badSelect),
        h('label', { class: 'input-row' }, h('span', {}, 'Good: the problem is not there'), goodSelect),
        h(
          'div',
          { class: 'bisect-actions' },
          button('Start bisect', { kind: 'primary', onClick: () => run(() => call('bisectStart', { bad: badSelect.value, good: goodSelect.value }), 'Bisect started.') }),
        ),
      );
    };
    const running = () => {
      if (status.culprit) {
        return [
          h('div', { class: 'banner success' }, icon('check'), h('span', { class: 'grow' }, 'Found the first bad commit.')),
          commitCard(status.culprit, 'First bad commit'),
          h('p', { class: 'list-meta' }, `End the bisect to go back to ${status.startedFrom}.`),
        ];
      }
      if (status.suspects?.length) {
        return [
          h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, 'Only skipped commits are left, so Git cannot narrow it down further. The first bad commit is one of these:')),
          status.suspects.map((commit) => commitCard(commit)),
        ];
      }
      const progress = status.remaining === 0 ? 'This should be the last commit to test.' : `Roughly ${plural(status.steps, 'more step')} after this · ${plural(status.remaining, 'commit')} left to test.`;
      return [
        status.current ? commitCard(status.current, 'Checked out now. Test it, then mark it.') : null,
        h('div', { class: 'list-meta' }, progress),
        h(
          'div',
          { class: 'bisect-actions' },
          button('Good', { kind: 'primary', iconName: 'check', title: 'The problem is not in this commit', onClick: () => run(() => call('bisectMark', { verdict: 'good', commit: status.current.sha }), 'Marked as good.') }),
          button('Bad', { kind: 'danger filled', iconName: 'alert', title: 'The problem is in this commit', onClick: () => run(() => call('bisectMark', { verdict: 'bad', commit: status.current.sha }), 'Marked as bad.') }),
          button('Skip', { title: 'This commit cannot be tested, for example because it does not build', onClick: () => run(() => call('bisectMark', { verdict: 'skip', commit: status.current.sha }), 'Skipped.') }),
        ),
      ];
    };
    const load = async () => {
      try {
        status = await call('bisectStatus');
        if (!status.active && !commits.length) commits = (await call('log', { ref: 'HEAD', limit: 300 })).commits;
      } catch (error) {
        replace(body, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      if (!status.active) {
        replace(body, commits.length > 1 ? startForm() : h('div', { class: 'diff-note' }, 'This branch needs at least two commits to bisect.'));
      } else {
        replace(
          body,
          running(),
          status.log.length ? h('details', { class: 'bisect-log' }, h('summary', {}, `Steps so far (${status.log.length})`), h('pre', { class: 'mono' }, status.log.join('\n'))) : null,
        );
      }
      body.dispatchEvent(new Event('change', { bubbles: true }));
    };
    await load();
    await dialog({
      title: 'Bisect',
      description: 'Find the commit that introduced a problem by testing commits between a good one and a bad one.',
      body,
      wide: true,
      initialFocus: null,
      actions: [
        { label: 'End bisect', disabled: () => !status?.active, value: async () => (await run(() => call('bisectReset'), 'Bisect ended.'), undefined) },
        { label: 'Close', primary: true, value: () => true },
      ],
    });
  }
}
