import { button } from '../dom.js';
import { plural, timeAgo } from '../format.js';
import { LIVE } from './store.js';

function runProblems(app, live) {
  const output = (entry) => button('Show output', { small: true, onClick: () => app.openExecution(entry.id) });
  const failed = app.store.failedRuns().map((entry) => ({
    key: `run-${entry.id}`,
    title: `${entry.name} failed`,
    where: entry.projectName,
    text: [entry.error?.message ?? (entry.exitCode === null ? 'It ended unexpectedly.' : `It ended with exit code ${entry.exitCode}.`), entry.stoppedAt ? timeAgo(entry.stoppedAt / 1000) : null].filter(Boolean).join(' '),
    actions: [output(entry), button('Run again', { small: true, iconName: 'restart', busy: true, onClick: () => app.actions.restart(entry) })],
  }));
  const unwell = live.filter((entry) => ['unhealthy', 'timeout'].includes(entry.readiness)).map((entry) => ({
    key: `health-${entry.id}`,
    tone: 'amber',
    iconName: 'alert',
    title: `${entry.name} ${entry.readiness === 'timeout' ? 'is not ready in time' : 'is unhealthy'}`,
    where: entry.projectName,
    text: entry.healthDetail ?? 'It runs, but its check does not succeed.',
    actions: [output(entry)],
  }));
  return [...failed, ...unwell];
}

function environmentProblems(app) {
  return app.store.data.environments.filter((entry) => entry.status.state === 'failed').map((entry) => {
    const broken = entry.status.components.filter((component) => component.state === 'failed').map((component) => component.name);
    return {
      key: `environment-${entry.id}`,
      title: `${entry.name} did not start completely`,
      where: 'Environment',
      text: broken.length ? `Failed: ${broken.join(', ')}.` : 'Open it to see which component stopped.',
      actions: [button('Open', { small: true, onClick: () => app.openEnvironment(entry.id) }), button('Retry failed', { small: true, iconName: 'restart', busy: true, onClick: () => app.actions.retryEnvironment(entry) })],
    };
  });
}

function projectProblems(app) {
  return app.store.data.projects.filter((entry) => entry.availabilityStatus !== 'available').map((entry) => ({
    key: `project-${entry.id}`,
    tone: 'amber',
    iconName: 'folder',
    title: `The folder of ${entry.name} ${entry.availabilityStatus === 'denied' ? 'cannot be read' : 'was not found'}`,
    text: entry.path,
    actions: [button('Locate…', { small: true, onClick: () => app.actions.relocateProject(entry) })],
  }));
}

function containerProblems(app) {
  if (!app.store.data.docker.available) return [];
  return (app.dockerContainers ?? []).filter((entry) => entry.health === 'unhealthy').map((entry) => ({
    key: `container-${entry.id}`,
    tone: 'amber',
    iconName: 'container',
    title: `${entry.name} is unhealthy`,
    where: 'Container',
    text: entry.image,
    actions: [button('Open', { small: true, onClick: () => app.openContainer(entry.id) })],
  }));
}

export function repositoriesOf(app) {
  const known = new Map((app.gitOverview?.repositories ?? []).map((item) => [item.path, item]));
  for (const project of app.store.data.projects) {
    const git = app.gitStates.get(project);
    if (git && !known.has(git.path)) known.set(git.path, git);
  }
  return [...known.values()];
}

function gitProblems(app) {
  return repositoriesOf(app).filter((item) => item.operation || item.changes?.conflicted).map((item) => ({
    key: `git-${item.path}`,
    tone: 'amber',
    iconName: 'branch',
    title: item.changes?.conflicted ? `${plural(item.changes.conflicted, 'conflict')} in ${item.name}` : `A ${item.operation} is in progress in ${item.name}`,
    where: 'Git',
    text: item.branch ? `On ${item.branch}.` : 'Not on a branch.',
    actions: [button('Open changes', { small: true, onClick: () => app.openRepository(item.path) })],
  }));
}

export function problemsOf(app) {
  const live = app.store.data.executions.filter((entry) => LIVE.has(entry.state));
  return [...runProblems(app, live), ...environmentProblems(app), ...projectProblems(app), ...containerProblems(app), ...gitProblems(app)];
}
