import { h } from '../dom.js';
import { ws } from './api.js';
import { check, choose, commandText, field, form, healthEditor, number, parseCommand, readNumber, readPorts, row, section, stepsEditor, text, variablesEditor } from './forms.js';

const TYPES = [
  ['service', 'Service: keeps running'],
  ['task', 'Task: runs once and finishes'],
  ['package-script', 'Package script'],
  ['command', 'Command'],
  ['docker', 'Docker command'],
  ['custom', 'Custom'],
];

export async function editConfiguration(app, { configuration = null, projectId = null } = {}) {
  const { projects, settings } = app.store.data;
  const defaults = settings.processes;
  const current = configuration ?? { name: '', type: 'service', executable: '', arguments: [], workingDirectory: '', environmentVariables: [], environmentFilePath: null, startupMode: 'non-interactive', restartPolicy: { mode: defaults.restartPolicy, maxRestarts: defaults.maxRestarts, delay: 1000 }, startupTimeout: defaults.startupTimeout, shutdownTimeout: defaults.shutdownTimeout, shutdownPolicy: 'inherit', expectedPorts: [], healthCheck: null, preRunCommands: [], postRunCommands: [], allowMultipleInstances: false, isRequired: false, enabled: true };
  const project = choose(projects.map((entry) => [entry.id, entry.name]), current.projectId ?? projectId ?? projects[0]?.id, { disabled: Boolean(configuration) });
  const name = text(current.name, { placeholder: 'API server' });
  const type = choose(TYPES, current.type);
  const command = text(commandText(current.executable, current.arguments), { class: 'mono', placeholder: 'npm run dev' });
  const directory = text(current.workingDirectory, { class: 'mono', placeholder: 'Project folder' });
  const file = text(current.environmentFilePath, { class: 'mono', placeholder: '.env' });
  const variables = variablesEditor(current.environmentVariables, { reveal: (variable) => ws('configurations.reveal', { id: current.id, name: variable }) });
  const ports = text(current.expectedPorts.join(', '), { placeholder: '3000, 3001' });
  const health = healthEditor(current.healthCheck);
  const interactive = check(current.startupMode === 'interactive', 'Run in a terminal', 'For programs that ask questions or draw their own interface.');
  const policy = choose([['never', 'Never'], ['on-failure', 'When it fails'], ['always', 'Whenever it ends']], current.restartPolicy.mode);
  const restarts = number(current.restartPolicy.maxRestarts);
  const delay = number(current.restartPolicy.delay / 1000);
  const startup = number(current.startupTimeout / 1000);
  const shutdown = number(current.shutdownTimeout / 1000);
  const quit = choose([['inherit', 'Use the setting'], ['stop', 'Stop it'], ['keep', 'Keep it running']], current.shutdownPolicy);
  const before = stepsEditor(current.preRunCommands, 'npm run build');
  const after = stepsEditor(current.postRunCommands, 'npm run seed');
  const several = check(current.allowMultipleInstances, 'Allow several at the same time');
  const required = check(current.isRequired, 'The project needs this', 'Started by “Start project” and used for the project’s state.');
  const enabled = check(current.enabled, 'Enabled');
  const read = async () => {
    const parsed = await parseCommand(command.value);
    if (!name.value.trim()) throw new Error('Enter a name.');
    return {
      name: name.value.trim(),
      type: type.value,
      ...parsed,
      workingDirectory: directory.value.trim(),
      environmentFilePath: file.value.trim() || null,
      environmentVariables: variables.read(),
      startupMode: interactive.input.checked ? 'interactive' : 'non-interactive',
      restartPolicy: { mode: policy.value, maxRestarts: readNumber(restarts, 'Restarts', { min: 1, max: 100 }), delay: readNumber(delay, 'Restart delay', { max: 600_000, scale: 1000 }) },
      startupTimeout: readNumber(startup, 'Time to become ready', { max: 3_600_000, scale: 1000 }),
      shutdownTimeout: readNumber(shutdown, 'Time to stop', { max: 600_000, scale: 1000 }),
      shutdownPolicy: quit.value,
      expectedPorts: readPorts(ports, 'Expected ports'),
      healthCheck: await health.read(),
      preRunCommands: await before.read(),
      postRunCommands: await after.read(),
      allowMultipleInstances: several.input.checked,
      isRequired: required.input.checked,
      enabled: enabled.input.checked,
    };
  };
  const saved = await form({
    title: configuration ? `Edit ${configuration.name}` : 'New run configuration',
    body: [
      row(field('Name', name), field('Project', project)),
      field('Command', command, 'Runs directly, without a shell. For pipes or &&, use: sh -c "…"'),
      row(field('Type', type), field('Working directory', directory, 'Relative to the project')),
      h('div', { class: 'ws-checks' }, required.node, interactive.node),
      section('Ports and readiness', Boolean(current.expectedPorts.length || current.healthCheck), field('Expected ports', ports, 'Checked before the start. Without a health check, the process is ready once they accept connections.'), health.node, field('Time to become ready (s)', startup, 'The process keeps running after this time; you are only told about it. 0 waits forever.')),
      section('Environment variables', current.environmentVariables.length > 0 || Boolean(current.environmentFilePath), field('Environment file', file, 'Relative to the working directory. Read at every start, never changed.'), variables.node, h('div', { class: 'ws-sub' }, 'Later values win: system, environment file, these variables, then those of a development environment.')),
      section('Steps before and after', current.preRunCommands.length > 0 || current.postRunCommands.length > 0, field('Before start, one command per line', before.node, 'The start stops if one fails.'), field('Once it is ready, one command per line', after.node)),
      section('Restart and stop', false, row(field('Restart', policy), field('At most', restarts), field('After (s)', delay)), row(field('Time to stop (s)', shutdown), field('When Prism quits', quit)), several.node, enabled.node),
    ],
    submit: async () => {
      const value = await read();
      if (configuration) return ws('configurations.update', { id: configuration.id, changes: value });
      return ws('configurations.create', { projectId: project.value, configuration: value });
    },
  });
  if (saved) await app.store.refresh();
  return saved;
}
