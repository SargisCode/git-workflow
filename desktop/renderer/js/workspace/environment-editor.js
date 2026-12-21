import { button, h, icon, replace } from '../dom.js';
import { attempt, ws } from './api.js';
import { check, choose, commandText, field, form, healthEditor, number, parseCommand, readNumber, readPorts, row, section, text, variablesEditor } from './forms.js';
import { iconButton } from './widgets.js';

const KINDS = [
  ['run', 'Run configuration'],
  ['compose', 'Docker Compose'],
  ['container', 'Container'],
  ['command', 'Command'],
];
const REQUIREMENTS = [
  ['ready', 'is ready'],
  ['started', 'has started'],
  ['completed', 'has finished'],
];

let counter = 0;
const draftId = () => `new-${(counter += 1)}`;

export async function editEnvironment(app, environment = null) {
  const { projects, configurations, docker } = app.store.data;
  const composeProjects = await attempt(() => ws('compose.list'));
  const containers = docker.available ? await attempt(() => ws('containers.list')) : { value: [] };
  const projectName = (id) => projects.find((entry) => entry.id === id)?.name ?? '?';
  const sources = {
    run: configurations.map((entry) => [entry.id, `${projectName(entry.projectId)}: ${entry.name}`]),
    compose: (composeProjects.value ?? []).map((entry) => [entry.id, `${entry.projectLabel}: ${entry.composeFilePath}`]),
    container: (containers.value ?? []).map((entry) => [entry.name, entry.name]),
  };
  const drafts = [];
  const list = h('div', { class: 'ws-stack' });
  const links = [...(environment?.dependencies ?? [])].map(({ sourceId, targetId, requirement }) => ({ sourceId, targetId, requirement }));
  const profiles = (environment?.profiles ?? []).map((profile) => ({ ...profile, componentIds: new Set(profile.componentIds) }));
  const profileBox = h('div', { class: 'ws-stack' });

  const nameOf = (draft) => draft.name.value.trim() || 'Unnamed';

  const drawLinks = () => {
    for (const draft of drafts) {
      const others = drafts.filter((entry) => entry !== draft);
      const own = links.filter((link) => link.targetId === draft.id);
      const free = others.filter((entry) => !own.some((link) => link.sourceId === entry.id));
      replace(
        draft.waits,
        own.map((link) => {
          const source = drafts.find((entry) => entry.id === link.sourceId);
          const requirement = choose(REQUIREMENTS, link.requirement, { 'aria-label': 'Requirement', onChange: (event) => {
            link.requirement = event.target.value;
          } });
          return h('div', { class: 'ws-inline' }, h('span', { class: 'tag accent' }, nameOf(source)), requirement, iconButton('close', `Do not wait for ${nameOf(source)}`, () => {
            links.splice(links.indexOf(link), 1);
            drawLinks();
          }, { kind: 'ghost' }));
        }),
        free.length ? choose([['', own.length ? 'Also wait for…' : 'Wait for…'], ...free.map((entry) => [entry.id, nameOf(entry)])], '', { 'aria-label': 'Wait for', onChange: (event) => {
          if (event.target.value) links.push({ sourceId: event.target.value, targetId: draft.id, requirement: 'ready' });
          drawLinks();
        } }) : null,
      );
    }
    drawProfiles();
  };

  const drawProfiles = () =>
    replace(
      profileBox,
      profiles.map((profile) => {
        const name = text(profile.name, { placeholder: 'Backend only', onInput: (event) => {
          profile.name = event.target.value;
        } });
        return h('div', { class: 'ws-profile' }, h('div', { class: 'ws-inline' }, name, iconButton('trash', 'Delete this profile', () => {
          profiles.splice(profiles.indexOf(profile), 1);
          drawProfiles();
        }, { kind: 'ghost' })), h('div', { class: 'ws-checks' }, drafts.map((draft) => {
          const box = check(profile.componentIds.has(draft.id), nameOf(draft));
          box.input.addEventListener('change', () => (box.input.checked ? profile.componentIds.add(draft.id) : profile.componentIds.delete(draft.id)));
          return box.node;
        })));
      }),
    );

  const add = (component) => {
    const overrides = component.overrides ?? { variables: [], services: [], profiles: [], healthCheck: null, command: null };
    const draft = { id: component.id ?? draftId(), type: component.type };
    draft.name = text(component.name, { placeholder: 'Name', 'aria-label': 'Component name', onInput: () => drawLinks() });
    draft.enabled = check(component.enabled ?? true, 'Start it by default');
    const options = sources[component.type] ?? [];
    const known = options.some(([value]) => value === component.referenceId);
    const choices = known || !component.referenceId ? options : [[component.referenceId, `${component.referenceId} (not found)`], ...options];
    draft.reference = component.type === 'command' ? null : choose([['', 'Choose…'], ...choices], component.referenceId ?? '', { 'aria-label': 'What it starts', onChange: () => {
      if (!draft.name.value.trim()) draft.name.value = draft.reference.selectedOptions[0].textContent.split(': ').at(-1);
      drawLinks();
    } });
    draft.waits = h('div', { class: 'ws-waits' });
    const command = overrides.command ?? { executable: '', arguments: [], workingDirectory: '', projectId: projects[0]?.id ?? null, expectedPorts: [] };
    const line = text(commandText(command.executable, command.arguments), { class: 'mono', placeholder: 'npm run worker' });
    const project = choose([['', 'No project'], ...projects.map((entry) => [entry.id, entry.name])], command.projectId ?? '');
    const directory = text(command.workingDirectory, { class: 'mono', placeholder: 'Project folder' });
    const ports = text(command.expectedPorts.join(', '), { placeholder: '4000' });
    const services = text(overrides.services.join(', '), { placeholder: 'All services' });
    const composeProfiles = text(overrides.profiles.join(', '), { placeholder: 'Those of the Compose project' });
    const variables = variablesEditor(overrides.variables, { reveal: (variable) => ws('environments.reveal', { id: environment.id, componentId: component.id, name: variable }) });
    const health = healthEditor(overrides.healthCheck);
    const names = (input) => input.value.split(',').map((entry) => entry.trim()).filter(Boolean);
    const body = {
      command: [field('Command', line), row(field('Project', project), field('Working directory', directory), field('Expected ports', ports))],
      compose: [row(field('Services', services, 'Separate them with commas'), field('Compose profiles', composeProfiles))],
    }[component.type];
    draft.node = h(
      'article',
      { class: 'ws-component' },
      h('div', { class: 'ws-inline' }, h('span', { class: 'tag' }, KINDS.find(([key]) => key === component.type)[1]), draft.name, draft.reference, iconButton('trash', 'Remove this component', () => {
        drafts.splice(drafts.indexOf(draft), 1);
        for (let index = links.length - 1; index >= 0; index -= 1) if ([links[index].sourceId, links[index].targetId].includes(draft.id)) links.splice(index, 1);
        for (const profile of profiles) profile.componentIds.delete(draft.id);
        draft.node.remove();
        drawLinks();
      }, { kind: 'ghost' })),
      body,
      h('div', { class: 'ws-waits-row' }, h('span', { class: 'ws-sub' }, 'Starts after'), draft.waits),
      section('More options', false, draft.enabled.node, h('div', { class: 'ws-panel-title' }, 'Extra health check'), health.node, ['run', 'command'].includes(component.type) ? [h('div', { class: 'ws-panel-title' }, 'Variables for this component'), variables.node] : null),
    );
    draft.read = async () => {
      if (!draft.name.value.trim()) throw new Error('Every component needs a name.');
      if (draft.reference && !draft.reference.value) throw new Error(`Choose what “${draft.name.value}” starts.`);
      return {
        id: draft.id,
        name: draft.name.value.trim(),
        type: draft.type,
        referenceId: draft.reference?.value ?? null,
        enabled: draft.enabled.input.checked,
        overrides: {
          variables: variables.read(),
          services: names(services),
          profiles: names(composeProfiles),
          healthCheck: await health.read(),
          command: component.type === 'command' ? { ...(await parseCommand(line.value)), workingDirectory: directory.value.trim(), projectId: project.value || null, expectedPorts: readPorts(ports, 'Expected ports') } : null,
        },
      };
    };
    drafts.push(draft);
    list.append(draft.node);
  };

  for (const component of environment?.components ?? []) add(component);
  const name = text(environment?.name ?? '', { placeholder: 'Shop, full stack' });
  const description = text(environment?.description ?? '');
  const failure = choose([['keep', 'Keep what already started'], ['stop-started', 'Stop what this start had started']], environment?.startupPolicy.onFailure ?? 'keep');
  const timeout = number((environment?.startupPolicy.timeout ?? 120_000) / 1000);
  const stopping = choose([['stop-all', 'Stop everything'], ['keep-infrastructure', 'Keep containers running']], environment?.shutdownPolicy ?? 'stop-all');
  const quitting = choose([['inherit', 'Use each command’s setting'], ['stop', 'Stop its processes'], ['keep', 'Keep its processes running']], environment?.exitPolicy ?? 'inherit');
  const shared = variablesEditor(environment?.variables ?? [], { reveal: (variable) => ws('environments.reveal', { id: environment.id, name: variable }) });
  drawLinks();
  const saved = await form({
    title: environment ? `Edit ${environment.name}` : 'New environment',
    size: 'wide ws-environment-dialog',
    description: 'An environment starts several services together, in the right order.',
    body: [
      row(field('Name', name), field('Description', description)),
      h('div', { class: 'ws-panel-title' }, icon('layers'), 'Components'),
      list,
      h('div', { class: 'ws-actions start' }, KINDS.map(([type, label]) => button(label, { small: true, iconName: 'plus', onClick: () => {
        add({ type, name: '' });
        drawLinks();
      } }))),
      section('Start and stop', false, row(field('If something does not start', failure), field('Wait for containers up to (s)', timeout)), row(field('When stopped', stopping), field('When Prism quits', quitting)), h('div', { class: 'ws-sub' }, 'Containers are only stopped. Containers, networks and volumes are never deleted.')),
      section('Variables for every component', (environment?.variables.length ?? 0) > 0, shared.node),
      section('Startup profiles', profiles.length > 0, h('div', { class: 'ws-sub' }, 'A profile starts a part of the environment, together with what that part needs.'), profileBox, h('div', { class: 'ws-actions start' }, button('Add profile', { small: true, iconName: 'plus', onClick: () => {
        profiles.push({ id: null, name: '', componentIds: new Set() });
        drawProfiles();
      } }))),
    ],
    submit: async () => {
      if (!name.value.trim()) throw new Error('Enter a name.');
      const components = [];
      for (const draft of drafts) components.push(await draft.read());
      if (profiles.some((profile) => !profile.name.trim())) throw new Error('Every profile needs a name.');
      const value = { name: name.value.trim(), description: description.value.trim(), startupPolicy: { onFailure: failure.value, timeout: readNumber(timeout, 'Waiting time', { min: 1000, max: 3_600_000, scale: 1000 }) }, shutdownPolicy: stopping.value, exitPolicy: quitting.value, variables: shared.read(), components, dependencies: links, profiles: profiles.map((profile) => ({ id: profile.id, name: profile.name.trim(), componentIds: [...profile.componentIds] })) };
      return environment ? ws('environments.update', { id: environment.id, environment: value }) : ws('environments.create', { environment: value });
    },
  });
  if (saved) await app.store.refresh();
  return saved;
}
