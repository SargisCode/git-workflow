import { button, h, icon, replace } from '../dom.js';
import { plural } from '../format.js';
import { attempt, ws } from './api.js';
import { check, commandText, field, form, row, text, toast } from './forms.js';

const ICON_SIZE = 96;

async function iconFrom(file) {
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('That image could not be read.'));
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = url;
  await image.decode().catch(() => {
    throw new Error('That file is not an image.');
  });
  const canvas = document.createElement('canvas');
  canvas.width = ICON_SIZE;
  canvas.height = ICON_SIZE;
  const scale = Math.max(ICON_SIZE / image.width, ICON_SIZE / image.height);
  canvas.getContext('2d').drawImage(image, (ICON_SIZE - image.width * scale) / 2, (ICON_SIZE - image.height * scale) / 2, image.width * scale, image.height * scale);
  return canvas.toDataURL('image/png');
}

function identityFields(project) {
  let image = project.icon?.startsWith('data:') ? project.icon : null;
  const name = text(project.name);
  const description = h('textarea', { rows: '2' });
  description.value = project.description ?? '';
  const tags = text((project.tags ?? []).join(', '), { placeholder: 'backend, client' });
  const letters = text(image ? '' : (project.icon ?? ''), { placeholder: 'Emoji or letters', maxlength: '8' });
  const favorite = check(project.isFavorite, 'Favorite');
  const picker = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true });
  const note = h('span', { class: 'ws-sub' }, image ? 'Uses an image' : '');
  picker.addEventListener('change', async () => {
    try {
      if (!picker.files[0]) return;
      image = await iconFrom(picker.files[0]);
      letters.value = '';
      note.textContent = 'Uses an image';
    } catch (error) {
      toast('error', error.message);
    }
  });
  letters.addEventListener('input', () => {
    image = null;
    note.textContent = '';
  });
  return {
    node: h('div', { class: 'ws-stack' }, row(field('Name', name), h('div', { class: 'field' }, 'Icon', h('div', { class: 'ws-inline' }, letters, button('Image…', { small: true, onClick: () => picker.click() }), picker), note)), field('Description', description), row(field('Tags', tags, 'Separate them with commas'), h('div', { class: 'field' }, 'List', favorite.node))),
    read: () => {
      if (!name.value.trim()) throw new Error('Enter a name.');
      return { name: name.value.trim(), description: description.value.trim(), tags: [...new Set(tags.value.split(',').map((tag) => tag.trim()).filter(Boolean))], icon: image ?? (letters.value.trim() || null), isFavorite: favorite.input.checked };
    },
  };
}

const rank = ({ name }) => {
  const script = name.split(': ').at(-1);
  if (script === 'dev') return 0;
  return /dev/.test(script) ? 1 : 2;
};

function mainServices(suggestions) {
  const best = new Map();
  for (const entry of suggestions.filter((item) => item.service)) {
    const current = best.get(entry.workingDirectory);
    if (!current || rank(entry) < rank(current)) best.set(entry.workingDirectory, entry);
  }
  return new Set(best.values());
}

const toConfiguration = (suggestion, isRequired) => ({ name: suggestion.name, type: suggestion.service ? 'service' : 'task', executable: suggestion.executable, arguments: suggestion.arguments, workingDirectory: suggestion.workingDirectory, expectedPorts: suggestion.expectedPorts ?? [], isRequired });

function suggestionsList(suggestions, { preselect }) {
  const main = mainServices(suggestions);
  const boxes = suggestions.map((suggestion) => ({ suggestion, input: h('input', { type: 'checkbox', checked: preselect && main.has(suggestion) }) }));
  return {
    node: suggestions.length ? h('div', { class: 'ws-suggestions' }, boxes.map(({ suggestion, input }) => h('label', { class: 'ws-suggestion' }, input, h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, suggestion.name), h('code', {}, commandText(suggestion.executable, suggestion.arguments))), h('span', { class: `tag ${suggestion.service ? 'green' : ''}` }, suggestion.service ? 'service' : 'task')))) : h('div', { class: 'ws-none' }, 'No commands were found. You can add your own later.'),
    read: () => boxes.filter(({ input }) => input.checked).map(({ suggestion }) => toConfiguration(suggestion, preselect && main.has(suggestion))),
  };
}

export async function registerProject(app, initialPath = null) {
  let dir = initialPath;
  if (!dir) {
    const chosen = await attempt(() => ws('projects.choose', { purpose: 'register' }));
    dir = chosen.value;
    if (!dir) return null;
  }
  const found = await attempt(() => ws('projects.discover', { path: dir }));
  if (!found.ok) return null;
  const discovered = found.value;
  if (discovered.duplicateOf) {
    toast('info', `This folder is already registered as “${discovered.duplicateOf.name}”.`);
    await app.openProject(discovered.duplicateOf.id);
    return null;
  }
  const identity = identityFields({ name: discovered.name, description: discovered.description, tags: [], icon: null, isFavorite: false });
  const commands = suggestionsList(discovered.suggestions, { preselect: true });
  const project = await form({
    title: 'Add project',
    description: 'Nothing is installed or started, and no file in the folder is changed.',
    confirmLabel: 'Register',
    body: [
      h('div', { class: 'remove-path', title: discovered.path }, icon('folder'), h('span', {}, discovered.path)),
      h('div', { class: 'ws-tags' }, discovered.technologies.map((name) => h('span', { class: 'tag accent' }, name)), discovered.packageManagers.map((entry) => h('span', { class: 'tag' }, entry.name)), discovered.isGitRepository ? h('span', { class: 'tag green' }, 'Git') : null, discovered.packages.length ? h('span', { class: 'tag' }, plural(discovered.packages.length, 'package')) : null),
      discovered.warnings.map((warning) => h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, warning))),
      identity.node,
      h('div', { class: 'ws-panel-title' }, 'Commands to save'),
      commands.node,
      discovered.composeFiles.length ? h('div', { class: 'ws-sub' }, `Docker Compose: ${discovered.composeFiles.join(', ')}`) : null,
      discovered.environmentFiles.length ? h('div', { class: 'ws-sub' }, `Environment files: ${discovered.environmentFiles.map((entry) => entry.name ?? entry).join(', ')}. Choose one in a command’s settings.`) : null,
    ],
    submit: () => ws('projects.register', { path: discovered.path, ...identity.read(), configurations: commands.read() }),
  });
  if (!project) return null;
  toast('success', `Registered ${project.name}.`);
  await app.store.refresh();
  await app.openProject(project.id);
  return project;
}

export async function editProject(app, project) {
  const identity = identityFields(project);
  const saved = await form({ title: `Edit ${project.name}`, body: identity.node, submit: () => ws('projects.update', { id: project.id, ...identity.read() }) });
  if (saved) await app.store.refresh();
}

export async function rescanProject(app, project) {
  const { ok, value } = await attempt(() => ws('projects.rescan', { id: project.id }));
  if (!ok) return;
  await app.store.refresh();
  if (!value.suggestions.length) {
    toast('success', 'Scanned the project. No new commands were found.');
    return;
  }
  const commands = suggestionsList(value.suggestions, { preselect: false });
  const list = h('div');
  replace(list, commands.node);
  const added = await form({ title: 'New commands found', description: 'Choose the ones to save as run configurations.', confirmLabel: 'Save selected', body: list, submit: async () => {
    const chosen = commands.read();
    for (const configuration of chosen) await ws('configurations.create', { projectId: project.id, configuration });
    return chosen.length;
  } });
  if (added) toast('success', `Saved ${plural(added, 'configuration')}.`);
  await app.store.refresh();
}
