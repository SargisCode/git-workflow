import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { confirm, dialog, showError } from './ui.js';

const FORMATS = [
  { value: 'zip', label: 'ZIP', extension: '.zip' },
  { value: 'tar.gz', label: 'tar.gz', extension: '.tar.gz' },
  { value: 'tar', label: 'tar', extension: '.tar' },
];

export function noteCard(app, commit) {
  const box = h('div', { class: 'card note-card' });
  const draw = (note) => {
    replace(
      box,
      h(
        'div',
        { class: 'card-head' },
        h('span', {}, icon('edit'), ' Note'),
        h(
          'span',
          { class: 'note-actions' },
          button(note ? 'Edit' : 'Add note…', { small: true, kind: 'ghost', title: 'Attach a note to this commit without changing it', onClick: () => edit(note) }),
          note ? button('Remove…', { small: true, kind: 'ghost danger', onClick: () => remove() }) : null,
        ),
      ),
      note ? h('pre', { class: 'body note-body' }, note) : h('div', { class: 'field-note' }, 'No note. Notes add information to a commit, such as a review result or a ticket, without changing the commit or its ID.'),
    );
  };
  const load = () =>
    call('noteGet', { sha: commit.sha })
      .then((result) => draw(result.note))
      .catch(() => box.remove());
  const edit = async (note) => {
    const area = h('textarea', { rows: 6, placeholder: 'For example: Reviewed by Ana · Fixes TICKET-123' }, note ?? '');
    const text = await dialog({
      title: note ? 'Edit note' : 'Add a note',
      description: `Attached to ${commit.sha.slice(0, 7)} “${commit.message.split('\n')[0]}”. The commit itself does not change. Notes are stored under refs/notes/commits and are not pushed unless you push that ref.`,
      body: area,
      wide: true,
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save note', primary: true, disabled: () => !area.value.trim(), value: () => area.value },
      ],
    });
    if (text && (await app.act(() => call('noteSet', { sha: commit.sha, text }), 'Note saved.'))) load();
  };
  const remove = async () => {
    const ok = await confirm({ title: 'Remove this note?', description: 'Only the note is removed; the commit does not change.', confirmLabel: 'Remove note', danger: true });
    if (ok && (await app.act(() => call('noteRemove', { sha: commit.sha }), 'Note removed.'))) load();
  };
  load();
  return box;
}

export class ArchiveDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open({ ref = null, label = null } = {}) {
    const target = ref ?? this.#app.state?.repository.branch ?? 'HEAD';
    let name;
    try {
      name = (await call('archiveName', { ref: target })).name;
    } catch (error) {
      return showError(error);
    }
    let format = 'zip';
    const formats = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Format' });
    const drawFormats = () => replace(formats, FORMATS.map((entry) => h('button', { type: 'button', class: `seg${entry.value === format ? ' active' : ''}`, 'aria-pressed': String(entry.value === format), onClick: () => ((format = entry.value), drawFormats()) }, entry.label)));
    drawFormats();
    const folder = h('input', { type: 'checkbox', checked: true });
    const choice = await dialog({
      title: 'Export archive',
      description: `Save the files of ${label ?? target} as a single archive, for example to send or deploy. Only committed files are included: no history, no uncommitted changes and no ignored files.`,
      body: [
        h('div', { class: 'field' }, 'Format', formats),
        h('label', { class: 'check' }, folder, h('span', {}, `Put the files inside a “${name}” folder`)),
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Choose where to save…', primary: true, value: () => format },
      ],
    });
    if (!choice) return;
    const extension = FORMATS.find((entry) => entry.value === choice).extension;
    const destination = await call('archive.chooseFile', { name, extension });
    if (!destination) return;
    await this.#app.act(() => call('exportArchive', { ref: target, format: choice, destination, prefix: folder.checked ? name : null }), 'Archive saved.');
  }
}
