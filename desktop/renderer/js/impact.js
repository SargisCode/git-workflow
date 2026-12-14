import { call } from './api.js';
import { fileLabel, h, icon } from './dom.js';
import { plural, timeAgo } from './format.js';
import { confirm, dialog } from './ui.js';

const SHOWN = 12;

function commitList(preview) {
  if (!preview.total) return null;
  const pushed = preview.commits.filter((commit) => commit.published).length;
  return h(
    'div',
    { class: 'impact-section' },
    h('div', { class: 'impact-head' }, icon('history'), h('strong', {}, plural(preview.total, 'commit')), pushed ? h('span', { class: 'tag amber' }, `${pushed} already pushed`) : null),
    h(
      'div',
      { class: 'impact-list' },
      preview.commits.slice(0, SHOWN).map((commit) =>
        h('div', { class: 'impact-row' }, h('span', { class: 'sha' }, commit.short), h('span', { class: 'grow ellipsis', title: commit.subject }, commit.subject), commit.published ? h('span', { class: 'tag amber' }, 'pushed') : null, h('span', { class: 'muted' }, timeAgo(commit.date))),
      ),
      preview.total > SHOWN ? h('div', { class: 'muted' }, `…and ${plural(preview.total - SHOWN, 'more commit')}`) : null,
    ),
  );
}

function fileList(title, files, tone) {
  if (!files.length) return null;
  return h(
    'div',
    { class: 'impact-section' },
    h('div', { class: 'impact-head' }, icon(tone === 'red' ? 'alert' : 'info'), h('strong', {}, title)),
    h(
      'div',
      { class: 'impact-list' },
      files.slice(0, SHOWN).map((file) => h('div', { class: 'impact-row' }, fileLabel(file.path), file.what ? h('span', { class: `tag ${tone}` }, file.what) : null)),
      files.length > SHOWN ? h('div', { class: 'muted' }, `…and ${plural(files.length - SHOWN, 'more file')}`) : null,
    ),
  );
}

export function impactBody(preview, { commitsTitle } = {}) {
  const commits = commitList(preview);
  if (commits && commitsTitle) commits.querySelector('.impact-head strong').textContent = `${commitsTitle}: ${plural(preview.total, 'commit')}`;
  const parts = [
    commits,
    fileList('Lost for good', preview.lost ?? [], 'red'),
    fileList('Moved to the Trash', (preview.trashed ?? []).map((path) => ({ path, what: 'new file' })), 'blue'),
    preview.keptStaged?.length ? h('div', { class: 'field-note' }, icon('info'), `Staged changes in ${plural(preview.keptStaged.length, 'file')} are kept.`) : null,
    preview.kept ? h('div', { class: 'field-note' }, icon('info'), `${plural(preview.kept, 'untracked file')} are not touched.`) : null,
    preview.recover ? h('div', { class: 'banner info' }, icon('info'), h('span', { class: 'grow' }, preview.recover)) : null,
  ].filter(Boolean);
  if (!parts.length) parts.push(h('div', { class: 'field-note' }, icon('check'), 'Nothing is lost.'));
  return h('div', { class: 'impact' }, parts);
}

export async function confirmWithPreview({ request, title, description, confirmLabel, danger = true, commitsTitle = null, extra = null }) {
  let preview;
  try {
    preview = await call('previewImpact', request);
  } catch (error) {
    return confirm({ title, description: `${description} (The preview could not be loaded: ${error.message})`, confirmLabel, danger });
  }
  const result = await dialog({
    title,
    description,
    body: [impactBody(preview, { commitsTitle }), typeof extra === 'function' ? extra(preview) : extra],
    wide: true,
    actions: [
      { label: 'Cancel', value: () => null },
      { label: confirmLabel, primary: true, kind: danger ? 'danger filled' : 'primary', value: () => true },
    ],
    initialFocus: null,
  });
  return result === true ? preview : null;
}
