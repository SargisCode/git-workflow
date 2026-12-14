import { call } from './api.js';
import { diffView } from './diff.js';
import { button, fileLabel, h, icon, replace } from './dom.js';
import { colorFor, fullDate, initials, plural, statusLetter, timeAgo } from './format.js';
import { dialog } from './ui.js';

const STATUS = { A: 'added', D: 'deleted', R: 'renamed', C: 'copied', M: 'modified', T: 'type changed' };

function avatar(name, email) {
  return h('span', { class: 'avatar tiny', style: `background:${colorFor(email || name)}`, title: `${name} <${email}>` }, initials(name));
}

function note(text) {
  return h('div', { class: 'empty-state' }, icon('info'), text);
}

function failure(error) {
  return h('div', { class: 'diff-note' }, error.message);
}

function toggle(label, active, onClick, title) {
  return h('button', { type: 'button', class: `seg${active ? ' active' : ''}`, title, 'aria-pressed': String(active), onClick }, label);
}

export class FileHistoryDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open({ path, ref = 'HEAD' }) {
    const list = h('div', { class: 'inspect-list' }, note('Loading…'));
    const detail = h('div', { class: 'inspect-detail' });
    const commits = [];
    let more = false;
    let selected = null;
    let finish = () => {};
    const leave = (next) => (finish(null), next());
    const drawDetail = () => {
      if (!selected) return replace(detail, note('Select a commit'));
      const entry = selected;
      replace(
        detail,
        h(
          'div',
          { class: 'inspect-head' },
          h('div', { class: 'list-main' }, h('strong', { class: 'list-title' }, entry.subject), h('span', { class: 'list-meta' }, avatar(entry.author, entry.email), entry.author, h('span', { class: 'sha' }, entry.short), h('span', { title: fullDate(entry.date) }, timeAgo(entry.date)), entry.original ? h('span', { class: 'tag blue' }, `renamed from ${entry.original}`) : null)),
          h(
            'div',
            { class: 'inspect-actions' },
            entry.status === 'D' ? null : button('Blame', { small: true, iconName: 'eye', title: 'Show who last changed each line of the file as it was in this commit', onClick: () => leave(() => this.#app.blamer.open({ path: entry.path, rev: entry.sha })) }),
            button('Open in History', { small: true, iconName: 'history', title: 'Show this commit in History', onClick: () => leave(() => this.#app.openCommit(entry.sha)) }),
          ),
        ),
        h('div', { class: 'inspect-diff' }, diffView({ load: (options) => call('fileDiff', { sha: entry.sha, path: entry.path, original: entry.original, ...options }), images: { old: entry.parents[0] ?? null, new: entry.sha }, empty: 'This commit did not change the file’s contents.' })),
      );
    };
    const draw = () => {
      replace(
        list,
        commits.length === 0
          ? note('No commits have changed this file yet.')
          : commits.map((entry) =>
              h(
                'button',
                { type: 'button', class: `inspect-row${entry === selected ? ' active' : ''}`, onClick: () => ((selected = entry), draw()) },
                h('span', { class: 'list-title', title: entry.subject }, entry.subject),
                h('span', { class: 'list-meta' }, avatar(entry.author, entry.email), entry.author, h('span', { title: fullDate(entry.date) }, timeAgo(entry.date)), entry.status && entry.status !== 'M' ? h('span', { class: `status-chip ${statusLetter(entry.status)}`, title: STATUS[entry.status] }, statusLetter(entry.status)) : null),
              ),
            ),
        more ? h('div', { class: 'load-more' }, button('Load more', { small: true, onClick: load })) : null,
      );
      drawDetail();
    };
    async function load() {
      try {
        const page = await call('fileLog', { path, ref, skip: commits.length, limit: 100 });
        commits.push(...page.commits);
        more = page.more;
        selected ??= commits[0] ?? null;
        draw();
      } catch (error) {
        replace(list, failure(error));
      }
    }
    load();
    await dialog({
      title: 'File history',
      description: h('span', {}, fileLabel(path), ref === 'HEAD' ? null : ` on ${ref}`),
      size: 'inspector',
      body: h('div', { class: 'inspect' }, list, detail),
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: null,
      bind: (done) => (finish = done),
    });
  }
}

export class BlameDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open({ path, rev = null }) {
    const stack = [];
    let view = { path, rev };
    let options = { ignoreWhitespace: false, detectMoves: false };
    let result = null;
    let chosen = null;
    let finish = () => {};
    const leave = (next) => (finish(null), next());
    const where = h('div', { class: 'inspect-where' });
    const bar = h('div', { class: 'diff-toolbar' });
    const info = h('div', { class: 'blame-info' });
    const table = h('div', { class: 'blame' });
    const go = (next) => {
      stack.push(view);
      view = next;
      chosen = null;
      load();
    };
    const drawBar = () => {
      replace(
        where,
        stack.length ? button('Back', { small: true, kind: 'ghost', iconName: 'arrowLeft', onClick: () => ((view = stack.pop()), (chosen = null), load()) }) : null,
        h('span', { class: 'pane-title' }, fileLabel(view.path)),
        h('span', { class: 'tag' }, view.rev ? `at ${result?.rev?.short ?? view.rev}` : 'working tree'),
      );
      replace(
        bar,
        toggle('Ignore whitespace', options.ignoreWhitespace, () => ((options = { ...options, ignoreWhitespace: !options.ignoreWhitespace }), load()), 'Skip changes that only touched spaces, tabs or line breaks and show the commit before them'),
        toggle('Detect moved lines', options.detectMoves, () => ((options = { ...options, detectMoves: !options.detectMoves }), load()), 'Credit lines that were moved or copied to the commit that first wrote them'),
      );
    };
    const drawInfo = () => {
      const commit = chosen && result?.commits[chosen];
      if (!commit) return replace(info, h('span', { class: 'muted' }, 'Click a commit on the left to see what you can do with it.'));
      if (commit.uncommitted) return replace(info, h('span', {}, h('strong', {}, 'Not committed yet'), ' — these lines are changes in your working tree.'));
      replace(
        info,
        h('span', { class: 'list-main' }, h('strong', { class: 'list-title' }, commit.summary), h('span', { class: 'list-meta' }, avatar(commit.author, commit.email), commit.author, h('span', { class: 'sha' }, commit.short), h('span', { title: fullDate(commit.date) }, timeAgo(commit.date)), commit.path && commit.path !== view.path ? h('span', { class: 'tag blue' }, `then ${commit.path}`) : null)),
        h(
          'span',
          { class: 'inspect-actions' },
          commit.boundary ? null : button('Blame before this change', { small: true, iconName: 'arrowLeft', title: 'Show the file as it was just before this commit', onClick: () => go({ path: commit.path ?? view.path, rev: `${commit.sha}^` }) }),
          button('File history', { small: true, iconName: 'history', onClick: () => leave(() => this.#app.fileHistory.open({ path: view.path, ref: view.rev ?? 'HEAD' })) }),
          button('Open in History', { small: true, iconName: 'history', onClick: () => leave(() => this.#app.openCommit(commit.sha)) }),
        ),
      );
    };
    const drawTable = () => {
      if (!result.lines.length) return replace(table, note('This file is empty.'));
      const dates = Object.values(result.commits).filter((commit) => !commit.uncommitted).map((commit) => commit.date);
      const oldest = Math.min(...dates);
      const span = Math.max(Math.max(...dates) - oldest, 1);
      let previous = null;
      const rows = result.lines.map((line) => {
        const commit = result.commits[line.sha];
        const start = line.sha !== previous;
        previous = line.sha;
        const age = commit.uncommitted ? 1 : (commit.date - oldest) / span;
        return h(
          'div',
          { class: `blame-row${start ? ' start' : ''}${line.sha === chosen ? ' chosen' : ''}`, style: `--age:${(0.15 + age * 0.85).toFixed(2)}` },
          h(
            'button',
            { type: 'button', class: 'blame-who', title: commit.uncommitted ? 'Not committed yet' : `${commit.summary}\n${commit.author} · ${fullDate(commit.date)}`, onClick: () => ((chosen = line.sha), drawInfo(), drawTable()) },
            start ? (commit.uncommitted ? h('span', { class: 'muted' }, 'Not committed') : [h('span', { class: 'sha' }, commit.short), h('span', { class: 'blame-author' }, commit.author), h('span', { class: 'muted' }, timeAgo(commit.date))]) : null,
          ),
          h('span', { class: 'blame-number' }, String(line.line)),
          h('code', { class: 'blame-code' }, line.text || ' '),
        );
      });
      replace(table, rows, result.truncated ? h('div', { class: 'diff-note' }, 'Only the first 20,000 lines are shown.') : null);
    };
    const load = async () => {
      drawBar();
      replace(table, note('Loading…'));
      replace(info);
      try {
        result = await call('blame', { path: view.path, rev: view.rev, ...options });
        drawBar();
        drawInfo();
        drawTable();
      } catch (error) {
        result = null;
        replace(table, failure(error));
      }
    };
    load();
    await dialog({
      title: 'Blame',
      description: 'Each line with the commit that last changed it. Brighter marks are more recent.',
      size: 'inspector',
      body: h('div', { class: 'blame-view' }, h('div', { class: 'blame-top' }, where, bar), info, table),
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: null,
      bind: (done) => (finish = done),
    });
  }
}

export class CompareDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open({ from = null, to = null } = {}) {
    const { local, remote } = this.#app.branches;
    const current = this.#app.state.repository.branch;
    const names = h('datalist', { id: 'compare-refs' }, [...local, ...remote].map((branch) => h('option', { value: branch.name })));
    call('tags')
      .then(({ tags }) => names.append(...tags.map((tag) => h('option', { value: tag.name }))))
      .catch(() => {});
    const field = (label, value, placeholder) => h('input', { type: 'text', value: value ?? '', placeholder, list: 'compare-refs', spellcheck: 'false', 'aria-label': label });
    const fromInput = field('From', from ?? current ?? 'HEAD', 'Branch, tag or commit');
    const toInput = field('To', to ?? '', 'Branch, tag or commit');
    const folderInput = h('input', { type: 'text', placeholder: 'Whole repository', spellcheck: 'false', 'aria-label': 'Folder or file' });
    const mode = h(
      'select',
      { 'aria-label': 'What to compare' },
      h('option', { value: 'branch' }, 'Changes on “To” since they split'),
      h('option', { value: 'direct' }, 'Every difference'),
    );
    const summary = h('div', { class: 'compare-summary' });
    const list = h('div', { class: 'inspect-list' }, note('Choose what to compare, then press Compare.'));
    const detail = h('div', { class: 'inspect-detail' });
    let result = null;
    let selected = null;
    let token = 0;
    const drawDetail = () => {
      if (!result || !selected) return replace(detail, note(result ? 'Select a file' : ''));
      const file = selected;
      replace(detail, h('div', { class: 'inspect-diff' }, diffView({ load: (options) => call('compareDiff', { base: result.base, to: result.to.sha, path: file.path, original: file.original, ...options }), images: { old: result.base, new: result.to.sha } })));
    };
    const drawList = () => {
      replace(
        list,
        result.files.length === 0
          ? note('No differences.')
          : result.files.map((file) =>
              h(
                'button',
                { type: 'button', class: `inspect-row file${file === selected ? ' active' : ''}`, onClick: () => ((selected = file), drawList()) },
                h('span', { class: `status-chip ${statusLetter(file.status)}`, title: STATUS[file.status] }, statusLetter(file.status)),
                fileLabel(file.path),
                file.original ? h('span', { class: 'tag' }, `from ${file.original}`) : null,
              ),
            ),
        result.truncated ? h('div', { class: 'diff-note' }, `Showing the first ${result.files.length} of ${result.total} files.`) : null,
      );
      drawDetail();
    };
    const run = async () => {
      const mine = ++token;
      const left = fromInput.value.trim();
      const right = toInput.value.trim();
      if (!left || !right) {
        replace(summary, h('span', { class: 'muted' }, 'Fill in both “From” and “To”.'));
        return;
      }
      replace(summary, h('span', { class: 'muted' }, 'Comparing…'));
      try {
        const next = await call('compare', { from: left, to: right, mode: mode.value, path: folderInput.value.trim() || null });
        if (mine !== token) return;
        result = next;
        selected = next.files[0] ?? null;
        const ahead = next.ahead === null ? null : `${next.to.rev} has ${plural(next.ahead, 'commit')} that ${next.from.rev} does not, and is missing ${plural(next.behind, 'commit')} from it.`;
        replace(
          summary,
          h('span', {}, h('strong', {}, plural(next.total, 'file')), next.mode === 'branch' ? ` changed on ${next.to.rev} since it split from ${next.from.rev}` : ` differ between ${next.from.rev} and ${next.to.rev}`, next.path ? ` in ${next.path}` : '', '.'),
          ahead ? h('span', { class: 'muted' }, ahead) : null,
        );
        drawList();
      } catch (error) {
        if (mine !== token) return;
        result = null;
        replace(summary, failure(error));
        replace(list);
        replace(detail);
      }
    };
    const enter = (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        run();
      }
    };
    const form = h(
      'div',
      { class: 'compare-form', 'data-enter': 'local', onKeydown: enter },
      h('label', { class: 'field' }, 'From', fromInput),
      h('button', { type: 'button', class: 'btn small ghost', title: 'Swap “From” and “To”', 'aria-label': 'Swap', onClick: () => ([fromInput.value, toInput.value] = [toInput.value, fromInput.value]) }, '⇄'),
      h('label', { class: 'field' }, 'To', toInput),
      h('label', { class: 'field' }, 'Show', mode),
      h('label', { class: 'field' }, 'Only in folder or file', folderInput),
      button('Compare', { kind: 'primary', onClick: run }),
      names,
    );
    if (from && to) run();
    await dialog({
      title: 'Compare',
      description: 'See what differs between two branches, tags or commits. Nothing in your repository changes.',
      size: 'inspector',
      body: h('div', { class: 'compare-view' }, form, summary, h('div', { class: 'inspect' }, list, detail)),
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: from && to ? null : toInput,
    });
  }
}
