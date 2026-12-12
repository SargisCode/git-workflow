import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog, showError, toast } from './ui.js';

const CONTEXT = 3;
const MARKERS = /^(<{7}|>{7}|={7}|\|{7})( |$)/m;
const KIND_LABELS = {
  'both-modified': 'changed on both sides',
  'both-added': 'added on both sides',
  'deleted-by-us': 'deleted on your side',
  'deleted-by-them': 'deleted on the incoming side',
  'added-by-us': 'added on your side only',
  'added-by-them': 'added on the incoming side only',
  'both-deleted': 'deleted on both sides',
};

const strip = (line) => line.replace(/\r?\n$/, '');
const joinLines = (lines) => lines.join('');

export class ConflictDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open(file) {
    let data;
    try {
      data = await call('conflictFile', { path: file });
    } catch (error) {
      showError(error);
      return false;
    }
    const resolved = data.textual ? await this.#textual(data) : await this.#whole(data);
    if (!resolved) return false;
    try {
      const result = await call('resolveConflict', { path: data.path, ...resolved });
      toast('success', result.lines?.at(-1)?.text ?? `Resolved ${data.path}.`, {
        detail: result.left ? `${plural(result.left, 'file')} still ${result.left === 1 ? 'has' : 'have'} conflicts.` : 'All conflicts are resolved. Continue to finish.',
      });
    } catch (error) {
      showError(error);
      return false;
    } finally {
      await this.#app.refresh();
    }
    return true;
  }

  async #whole(data) {
    const { sides } = data;
    const describe = (side) =>
      !side.exists ? 'Deleted on this side' : side.binary ? `Binary file · ${formatSize(side.size)}` : `Text file · ${formatSize(side.size)}`;
    const options = [
      data.current.exists
        ? { take: 'current', title: `Keep ${sides.currentLabel.toLowerCase()}`, detail: `${sides.currentDetail} · ${describe(data.current)}`, tone: 'current' }
        : { take: 'current', title: 'Delete the file', detail: `As on your side (${sides.currentDetail})`, tone: 'current' },
      data.incoming.exists
        ? { take: 'incoming', title: `Keep ${sides.incomingLabel.toLowerCase()}`, detail: `${sides.incomingDetail} · ${describe(data.incoming)}`, tone: 'incoming' }
        : { take: 'incoming', title: 'Delete the file', detail: `As on the incoming side (${sides.incomingDetail})`, tone: 'incoming' },
    ];
    if (data.current.exists && data.incoming.exists) options.push({ take: 'delete', title: 'Delete the file', detail: 'Remove it from both sides', tone: 'neutral' });
    let choice = null;
    const list = h('div', { class: 'conflict-choices' });
    const draw = () =>
      replace(
        list,
        options.map((option) =>
          h(
            'button',
            { type: 'button', class: `conflict-choice tone-${option.tone}${choice === option.take ? ' active' : ''}`, onClick: () => ((choice = option.take), draw(), refresh()) },
            h('span', { class: 'radio' }),
            h('div', {}, h('strong', {}, option.title), h('span', {}, option.detail)),
          ),
        ),
      );
    let refresh = () => {};
    draw();
    const reason = !data.current.exists || !data.incoming.exists
      ? 'One side changed this file and the other deleted it, so there are no lines to compare.'
      : 'This is a binary file, so it cannot be merged line by line. Keep one of the versions.';
    const actions = [
      { label: 'Cancel', value: () => null },
      { label: 'Resolve', primary: true, disabled: () => !choice, value: () => ({ take: choice }) },
    ];
    const pending = dialog({
      title: data.path,
      description: `Conflict: ${KIND_LABELS[data.kind] ?? 'changed on both sides'}. ${reason}`,
      body: list,
      actions,
      size: 'clone',
    });
    refresh = () => {
      for (const action of actions) if (action.disabled && action.node) action.node.disabled = action.disabled();
    };
    refresh();
    return pending;
  }

  async #textual(data) {
    const { sides } = data;
    const chunks = data.chunks.map((chunk, index) => ({ ...chunk, index, resolution: null, text: '', choice: null, expanded: false }));
    const conflicts = chunks.filter((chunk) => chunk.type === 'conflict');
    let showBase = false;
    let focused = 0;
    const rows = h('div', { class: 'merge-rows' });
    const progress = h('span', { class: 'merge-progress' });
    const scroller = h('div', { class: 'merge-scroll' }, rows);

    const lineList = (lines, start, kind, empty) =>
      lines.length
        ? lines.map((line, offset) => h('div', { class: `merge-line ${kind}` }, h('span', { class: 'ln' }, start === null ? '' : start + offset), h('span', { class: 'code' }, strip(line) || ' ')))
        : h('div', { class: `merge-line empty ${kind}` }, h('span', { class: 'ln' }), h('span', { class: 'code muted' }, empty));

    const choose = (chunk, choice) => {
      chunk.choice = choice;
      chunk.resolution = choice === 'edit' ? chunk.resolution ?? 'edited' : choice;
      if (choice === 'current') chunk.text = joinLines(chunk.current);
      else if (choice === 'incoming') chunk.text = joinLines(chunk.incoming);
      else if (choice === 'both') chunk.text = joinLines([...chunk.current, ...chunk.incoming]);
      else if (choice === 'both-reversed') chunk.text = joinLines([...chunk.incoming, ...chunk.current]);
      else if (choice === 'none') chunk.text = '';
      else if (choice === 'edit' && !chunk.text) chunk.text = joinLines(chunk.current);
      draw();
      const next = conflicts.find((other) => !other.resolution);
      if (next && choice !== 'edit') focus(conflicts.indexOf(next), false);
    };
    const reset = (chunk) => {
      chunk.choice = null;
      chunk.resolution = null;
      chunk.text = '';
      draw();
    };

    const commonRow = (chunk, numbers) => {
      const long = chunk.lines.length > CONTEXT * 2 + 2 && !chunk.expanded;
      const first = chunk.index === 0;
      const last = chunk.index === chunks.length - 1;
      const head = long ? (first ? [] : chunk.lines.slice(0, CONTEXT)) : chunk.lines;
      const tail = long ? (last ? [] : chunk.lines.slice(-CONTEXT)) : [];
      const hidden = chunk.lines.length - head.length - tail.length;
      const column = (start) => [
        lineList(head, start, 'common'),
        long ? h('button', { type: 'button', class: 'merge-fold', onClick: () => ((chunk.expanded = true), draw()) }, `⋯ ${plural(hidden, 'unchanged line')}`) : null,
        tail.length ? lineList(tail, start + chunk.lines.length - tail.length, 'common') : null,
      ];
      return h('div', { class: 'merge-row common' }, h('div', { class: 'merge-cell' }, column(numbers.current)), h('div', { class: 'merge-cell result' }, column(numbers.result)), h('div', { class: 'merge-cell' }, column(numbers.incoming)));
    };

    const conflictRow = (chunk, numbers, position) => {
      const done = Boolean(chunk.resolution);
      const sideHead = (tone, label, choice, arrowFirst) =>
        h(
          'div',
          { class: `merge-side-head tone-${tone}` },
          h('span', {}, `${label} · ${plural(chunk[choice].length, 'line')}`),
          button(arrowFirst ? '‹ Accept' : 'Accept ›', { small: true, kind: chunk.choice === choice ? 'primary' : '', title: `Use ${label.toLowerCase()} for this conflict`, onClick: () => choose(chunk, choice) }),
        );
      let middle;
      if (!done) {
        middle = h(
          'div',
          { class: 'merge-pending' },
          h('div', { class: 'merge-pending-title' }, icon('alert'), `Conflict ${position + 1} of ${conflicts.length}`),
          h(
            'div',
            { class: 'merge-pending-actions' },
            button('Yours', { small: true, onClick: () => choose(chunk, 'current') }),
            button('Both · yours first', { small: true, onClick: () => choose(chunk, 'both') }),
            button('Both · incoming first', { small: true, onClick: () => choose(chunk, 'both-reversed') }),
            button('Incoming', { small: true, onClick: () => choose(chunk, 'incoming') }),
            button('Neither', { small: true, kind: 'ghost', onClick: () => choose(chunk, 'none') }),
            button('Edit…', { small: true, kind: 'ghost', iconName: 'edit', onClick: () => choose(chunk, 'edit') }),
          ),
          showBase ? h('div', { class: 'merge-base' }, h('div', { class: 'merge-base-title' }, 'Before both changes (common ancestor)'), lineList(chunk.base, null, 'base', 'The lines did not exist yet.')) : null,
        );
      } else {
        const area = h('textarea', { class: 'merge-edit', spellcheck: 'false', wrap: 'off', rows: Math.max(1, splitCount(chunk.text)), value: chunk.text });
        area.addEventListener('input', () => {
          chunk.text = area.value;
          chunk.resolution = 'edited';
          area.rows = Math.max(1, splitCount(area.value));
          tag.textContent = describeResolution(chunk);
          updateProgress();
        });
        const tag = h('span', { class: 'merge-resolved-tag' }, describeResolution(chunk));
        middle = h(
          'div',
          { class: 'merge-resolved' },
          h('div', { class: 'merge-resolved-head' }, icon('check'), tag, h('span', { class: 'spacer' }), button('Undo', { small: true, kind: 'ghost', onClick: () => reset(chunk) })),
          area,
        );
      }
      return h(
        'div',
        { class: `merge-row conflict${done ? ' done' : ''}${position === focused ? ' focused' : ''}`, dataset: { conflict: String(position) } },
        h('div', { class: 'merge-cell side current' }, sideHead('current', 'Yours', 'current', false), lineList(chunk.current, numbers.current, 'current', 'Nothing here on your side.')),
        h('div', { class: 'merge-cell result' }, middle),
        h('div', { class: 'merge-cell side incoming' }, sideHead('incoming', 'Incoming', 'incoming', true), lineList(chunk.incoming, numbers.incoming, 'incoming', 'Nothing here on the incoming side.')),
      );
    };

    const updateProgress = () => {
      const open = conflicts.filter((chunk) => !chunk.resolution).length;
      replace(progress, open ? [icon('alert'), `${plural(open, 'conflict')} left of ${conflicts.length}`] : [icon('check'), `All ${plural(conflicts.length, 'conflict')} resolved`]);
      progress.classList.toggle('done', !open);
      refresh();
    };

    const draw = () => {
      const numbers = { current: 1, result: 1, incoming: 1 };
      const built = [];
      let position = 0;
      for (const chunk of chunks) {
        if (chunk.type === 'common') {
          built.push(commonRow(chunk, { ...numbers }));
          numbers.current += chunk.lines.length;
          numbers.incoming += chunk.lines.length;
          numbers.result += chunk.lines.length;
        } else {
          built.push(conflictRow(chunk, { ...numbers }, position));
          numbers.current += chunk.current.length;
          numbers.incoming += chunk.incoming.length;
          numbers.result += chunk.resolution ? splitCount(chunk.text) : 0;
          position += 1;
        }
      }
      replace(rows, built);
      updateProgress();
    };

    const focus = (position, smooth = true) => {
      if (!conflicts.length) return;
      focused = (position + conflicts.length) % conflicts.length;
      for (const row of rows.querySelectorAll('.merge-row.conflict')) row.classList.toggle('focused', row.dataset.conflict === String(focused));
      rows.querySelector(`[data-conflict="${focused}"]`)?.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    };

    const takeAll = (choice) => {
      for (const chunk of conflicts) if (!chunk.resolution || chunk.resolution !== 'edited') choose(chunk, choice);
      draw();
    };

    const baseToggle = h('input', { type: 'checkbox', 'data-enter': 'local' });
    baseToggle.addEventListener('change', () => {
      showBase = baseToggle.checked;
      draw();
    });

    const toolbar = h(
      'div',
      { class: 'merge-toolbar' },
      progress,
      h('span', { class: 'spacer' }),
      button('', { small: true, kind: 'ghost', iconName: 'chevron', title: 'Previous conflict', onClick: () => focus(focused - 1) }),
      button('', { small: true, kind: 'ghost', iconName: 'chevron', title: 'Next conflict', onClick: () => focus(focused + 1) }),
      h('label', { class: 'check' }, baseToggle, 'Show the common ancestor'),
      button('All yours', { small: true, onClick: () => takeAll('current') }),
      button('All incoming', { small: true, onClick: () => takeAll('incoming') }),
    );
    toolbar.querySelectorAll('.btn [data-icon]')[0]?.classList.add('flip');

    const header = h(
      'div',
      { class: 'merge-columns' },
      h('div', { class: 'merge-column-head tone-current' }, h('strong', {}, sides.currentLabel), h('span', {}, sides.currentDetail)),
      h('div', { class: 'merge-column-head tone-result' }, h('strong', {}, 'Result'), h('span', {}, 'What the file will contain · editable')),
      h('div', { class: 'merge-column-head tone-incoming' }, h('strong', {}, sides.incomingLabel), h('span', {}, sides.incomingDetail)),
    );

    const content = () =>
      chunks
        .map((chunk, index) => {
          if (chunk.type === 'common') return joinLines(chunk.lines);
          let text = chunk.text;
          const following = chunks.slice(index + 1).some((other) => (other.type === 'common' ? other.lines.length : other.text));
          const original = [...chunk.current, ...chunk.incoming].at(-1) ?? '';
          if (text && following && !text.endsWith('\n')) text += original.endsWith('\r\n') ? '\r\n' : '\n';
          return text;
        })
        .join('');

    const actions = [
      { label: 'Cancel', value: () => null },
      {
        label: 'Mark as resolved',
        primary: true,
        disabled: () => conflicts.some((chunk) => !chunk.resolution),
        value: async () => {
          const text = content();
          if (MARKERS.test(text)) {
            const ok = await confirm({ title: 'The result still has conflict markers', description: 'Lines like <<<<<<< or >>>>>>> are still in the file. Save it anyway?', confirmLabel: 'Save anyway' });
            if (!ok) return undefined;
          }
          return { content: text };
        },
      },
    ];
    let refresh = () => {};
    draw();
    const pending = dialog({
      title: data.path,
      description: `${plural(conflicts.length, 'conflict')} · ${KIND_LABELS[data.kind] ?? 'changed on both sides'}. Choose a side for each conflict, combine them, or edit the result.`,
      body: h('div', { class: 'merge-view' }, toolbar, header, scroller),
      actions,
      size: 'merge',
      initialFocus: null,
    });
    refresh = () => {
      for (const action of actions) if (action.disabled && action.node) action.node.disabled = action.disabled();
    };
    refresh();
    requestAnimationFrame(() => focus(0, false));
    return pending;
  }
}

function splitCount(text) {
  if (!text) return 0;
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function describeResolution(chunk) {
  return { current: 'Yours', incoming: 'Incoming', both: 'Both · yours first', 'both-reversed': 'Both · incoming first', none: 'Neither (removed)', edited: 'Edited by hand', edit: 'Edited by hand' }[chunk.resolution] ?? 'Resolved';
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
