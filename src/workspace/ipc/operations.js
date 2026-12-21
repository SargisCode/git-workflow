import path from 'node:path';
import { splitCommandLine } from '../core/command-line.js';
import { processError, validationError } from '../core/errors.js';
import { t } from '../core/schema.js';
import { COMPOSE_ACTIONS } from '../docker/compose-service.js';
import { environmentInput } from '../orchestration/environment-store.js';
import { configurationChanges, configurationInput } from '../run/configuration-service.js';
import { SETTINGS } from '../settings/definitions.js';
import * as shape from './shapes.js';

const id = t.id();
const name = t.string({ min: 1, max: 200 });
const none = t.object({});
const byId = t.object({ id });
const limit = t.optional(t.integer({ min: 1, max: 100_000 }), 1000);
const ids = t.optional(t.nullable(t.array(id, { max: 200 })), null);
const reference = t.string({ min: 1, max: 1024 });
const absolute = t.string({ min: 1, max: 4096 });
const commandLine = t.string({ min: 1, max: 16_384 });
const icon = t.nullable(t.string({ max: 70_000 }));
const tags = t.array(t.string({ min: 1, max: 50 }), { max: 30 });
const services = t.optional(t.array(t.string({ min: 1, max: 200 }), { max: 100 }), []);
const profiles = t.optional(t.nullable(t.array(t.string({ min: 1, max: 200 }), { max: 50 })), null);
const size = { cols: t.integer({ min: 2, max: 1000 }), rows: t.integer({ min: 1, max: 1000 }) };
const logSource = { kind: t.oneOf(['execution', 'job', 'environment', 'application', 'terminal', 'container', 'compose']), id: t.string({ min: 1, max: 500 }) };
const startOptions = { componentIds: ids, profileId: t.optional(t.nullable(id), null), ignorePorts: t.optional(t.boolean(), false) };

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function words(line) {
  const parts = splitCommandLine(line);
  if (!parts.length) throw validationError('Enter a command.');
  return parts;
}

export function createOperations(workspace, host) {
  const { projects, editors, configurations, processes, terminals, docker, compose, jobs, orchestration, monitoring, logCenter, activity, notifications, settings, secrets, projectView } = workspace;

  const projectOf = (projectId) => (projectId ? projects.getProject(projectId) : null);

  const describeProjectRemoval = ({ id: projectId }) => {
    const project = projects.getProject(projectId);
    const own = configurations.listConfigurations(projectId);
    const running = processes.listExecutions({ activeOnly: true }).filter((entry) => entry.projectId === projectId);
    return {
      title: `Remove ${project.name} from Prism?`,
      consequences: [`The folder ${project.path} and its files are not touched.`, `${plural(own.length, 'run configuration')} of this project ${own.length === 1 ? 'is' : 'are'} deleted.`, ...(running.length ? [`${plural(running.length, 'process')} keep running until you stop them in the Run Manager.`] : [])],
    };
  };

  const describeConfigurationRemoval = ({ id: configurationId }) => {
    const configuration = configurations.getConfiguration(configurationId);
    const running = processes.listExecutions({ activeOnly: true }).filter((entry) => entry.configurationId === configurationId);
    const used = orchestration.listEnvironments().filter((environment) => environment.components.some((component) => component.type === 'run' && component.referenceId === configurationId));
    return { title: `Delete “${configuration.name}”?`, consequences: ['The saved command, its variables and its secrets are deleted.', ...(running.length ? ['It is running now. The process keeps running until you stop it.'] : []), ...(used.length ? [`These environments use it and will miss a component: ${used.map((environment) => environment.name).join(', ')}.`] : [])] };
  };

  const describePortRelease = async ({ port, pid }) => {
    const { listeners } = await monitoring.inspectPort(port);
    const owner = listeners.find((entry) => entry.pid === pid);
    if (!owner) throw processError('port-changed', `The process ${pid} no longer uses port ${port}.`);
    if (pid === process.pid || pid === process.ppid || pid <= 1) throw processError('protected-process', 'That process cannot be ended from here.');
    if (owner.container) throw processError('port-of-container', `Port ${port} is published by the container ${owner.container}.`, { recovery: ['Stop the container in Docker instead.'] });
    return { title: `End ${owner.process ?? 'the process'} (PID ${pid})?`, consequences: [`It listens on port ${port}.`, owner.managed ? `Prism started it: “${owner.owner}”.` : 'Prism did not start it. Unsaved work in that program may be lost.', 'It and the processes it started are asked to quit, and ended by force if they do not.'] };
  };

  const describeTermination = ({ id: executionId }) => {
    const execution = processes.getExecution(executionId);
    return { title: `Force terminate ${execution.name}?`, consequences: ['The process and everything it started end immediately.', 'Nothing it has not saved yet is kept.'] };
  };

  const openSession = ({ projectId, cwd, shell, name: label, cols, rows }) => {
    const project = projectOf(projectId);
    if (project) projects.touch(project.id);
    return terminals.createSession({ project, cwd, shell, name: label, cols, rows });
  };

  const containerShell = async (containerId, dimensions) => {
    const { executable, args, env, container } = await docker.shellCommand(containerId);
    return terminals.createSession({ shell: executable, args, variables: env.DOCKER_CONTEXT ? { DOCKER_CONTEXT: env.DOCKER_CONTEXT } : {}, name: container.name, kind: 'container', metadata: { containerId: container.id }, ...dimensions });
  };

  const define = (request, response, handler, extra = {}) => ({ request, response, handler, ...extra });
  const guarded = (request, response, describe, handler) => define(request, response, handler, { describe });

  return {
    'workspace.snapshot': define(none, shape.anything, () => workspace.snapshot()),

    'projects.list': define(none, shape.listOf(shape.project), () => projectView.list()),
    'projects.get': define(byId, shape.project, ({ id: projectId }) => projectView.get(projectId)),
    'projects.open': define(byId, shape.project, ({ id: projectId }) => {
      projects.touch(projectId);
      return projectView.get(projectId);
    }),
    'projects.choose': define(t.object({ purpose: t.optional(t.oneOf(['register', 'relocate', 'directory']), 'register'), current: t.optional(t.nullable(absolute), null) }), shape.nullable(shape.string), ({ purpose, current }) => host.chooseDirectory({ purpose, current: current ?? (settings.get('projects').defaultDirectory || null) })),
    'projects.discover': define(t.object({ path: absolute }), shape.anything, ({ path: dir }) => projects.discoverProject(dir)),
    'projects.register': define(t.object({ path: absolute, name: t.optional(name), description: t.optional(t.string({ max: 2000 })), icon: t.optional(icon), tags: t.optional(tags, []), isFavorite: t.optional(t.boolean(), false), configurations: t.optional(t.array(configurationInput, { max: 200 }), []) }), shape.project, async ({ configurations: approved, ...input }) => {
      const project = projects.registerProject(input);
      try {
        for (const configuration of approved) await configurations.createConfiguration(project.id, configuration);
      } catch (error) {
        projects.removeProject(project.id);
        throw error;
      }
      if (project.metadata.composeFiles.length) compose.discoverComposeProjects(project.id);
      return projectView.get(project.id);
    }),
    'projects.update': define(t.object({ id, name: t.optional(name), description: t.optional(t.string({ max: 2000 })), icon: t.optional(icon), tags: t.optional(tags), isFavorite: t.optional(t.boolean()) }), shape.project, ({ id: projectId, ...changes }) => {
      projects.updateProject(projectId, changes);
      return projectView.get(projectId);
    }),
    'projects.relocate': define(t.object({ id, path: absolute }), shape.project, ({ id: projectId, path: dir }) => {
      projects.relocateProject(projectId, dir);
      return projectView.get(projectId);
    }),
    'projects.rescan': define(byId, shape.anything, ({ id: projectId }) => {
      const discovered = projects.detectTechnologies(projectId);
      compose.discoverComposeProjects(projectId);
      const known = new Set(configurations.listConfigurations(projectId).map((entry) => `${entry.workingDirectory}\0${entry.command}`));
      return { ...discovered, suggestions: discovered.suggestions.filter((entry) => !known.has(`${entry.workingDirectory}\0${[entry.executable, ...entry.arguments].join(' ')}`)) };
    }),
    'projects.revalidate': define(byId, shape.project, ({ id: projectId }) => {
      projects.revalidateProject(projectId);
      return projectView.get(projectId);
    }),
    'projects.remove': guarded(byId, shape.done, describeProjectRemoval, ({ id: projectId }) =>
      workspace.db.transaction(() => {
        configurations.forgetProject(projectId);
        return projects.removeProject(projectId);
      }),
    ),
    'projects.git': define(byId, shape.nullable(shape.anything), ({ id: projectId }) => host.gitOverview(projects.getProject(projectId).path)),
    'projects.reveal': define(byId, shape.flag, ({ id: projectId }) => host.reveal(projects.getProject(projectId).path)),
    'projects.openEditor': define(t.object({ id, editorId: t.optional(t.nullable(t.string({ max: 100 })), null) }), shape.done, ({ id: projectId, editorId }) => editors.open(projects.getProject(projectId), editorId)),
    'editors.list': define(none, shape.listOf(shape.anything), () => editors.list()),

    'configurations.list': define(t.object({ projectId: t.optional(t.nullable(id), null) }), shape.listOf(shape.configuration), ({ projectId }) => configurations.listConfigurations(projectId)),
    'configurations.create': define(t.object({ projectId: id, configuration: configurationInput }), shape.configuration, ({ projectId, configuration }) => configurations.createConfiguration(projectId, configuration)),
    'configurations.update': define(t.object({ id, changes: configurationChanges }), shape.configuration, ({ id: configurationId, changes }) => configurations.updateConfiguration(configurationId, changes)),
    'configurations.duplicate': define(byId, shape.configuration, ({ id: configurationId }) => configurations.duplicateConfiguration(configurationId)),
    'configurations.validate': define(byId, shape.anything, ({ id: configurationId }) => configurations.validateConfiguration(configurationId)),
    'configurations.reveal': define(t.object({ id, name: t.string({ min: 1, max: 300 }) }), shape.nullable(shape.string), ({ id: configurationId, name: variable }) => configurations.revealVariable(configurationId, variable)),
    'configurations.delete': guarded(byId, shape.done, describeConfigurationRemoval, ({ id: configurationId }) => configurations.deleteConfiguration(configurationId)),
    'commands.parse': define(t.object({ line: commandLine }), shape.anything, ({ line }) => {
      const [executable, ...args] = words(line);
      return { executable, arguments: args };
    }),

    'executions.start': define(t.object({ configurationId: id, ignorePorts: t.optional(t.boolean(), false) }), shape.execution, async (request) => {
      const execution = await processes.startExecution(request);
      if (execution.projectId) projects.touch(execution.projectId);
      return execution;
    }),
    'executions.run': define(t.object({ projectId: id, line: commandLine, workingDirectory: t.optional(t.string({ max: 4096 }), ''), interactive: t.optional(t.boolean(), false) }), shape.execution, ({ projectId, line, workingDirectory, interactive }) => {
      const project = projects.getProject(projectId);
      const [executable, ...args] = words(line);
      return processes.startOnce({ project, cwd: path.resolve(project.path, workingDirectory || '.'), executable, args, interactive });
    }),
    'executions.stop': define(byId, shape.execution, ({ id: executionId }) => processes.stopExecution(executionId)),
    'executions.restart': define(t.object({ id, ignorePorts: t.optional(t.boolean(), false) }), shape.execution, ({ id: executionId, ignorePorts }) => processes.restartExecution(executionId, { ignorePorts })),
    'executions.terminate': guarded(byId, shape.execution, describeTermination, ({ id: executionId }) => processes.terminateExecution(executionId)),
    'executions.cancelRestart': define(byId, shape.execution, ({ id: executionId }) => processes.cancelRestart(executionId)),
    'executions.stopAll': define(t.object({ projectId: t.optional(t.nullable(id), null) }), shape.anything, ({ projectId }) => processes.stopAll({ filter: (entry) => !projectId || entry.spec.project?.id === projectId })),
    'executions.input': define(t.object({ id, data: t.string({ max: 65_536 }) }), shape.flag, ({ id: executionId, data }) => {
      processes.writeInput(executionId, data);
      return true;
    }),
    'executions.get': define(byId, shape.execution, ({ id: executionId }) => processes.getExecution(executionId)),
    'executions.list': define(t.object({ projectId: t.optional(t.nullable(id), null), configurationId: t.optional(t.nullable(id), null), activeOnly: t.optional(t.boolean(), false), limit: t.optional(t.integer({ min: 1, max: 1000 }), 200) }), shape.listOf(shape.execution), (request) => processes.listExecutions(request)),
    'executions.clearHistory': guarded(none, shape.flag, () => ({ title: 'Clear the execution history?', consequences: ['Records and saved logs of finished processes are deleted.', 'Running processes are not affected.'] }), () => processes.clearHistory()),

    'terminals.shells': define(none, shape.anything, () => terminals.shells()),
    'terminals.list': define(none, shape.listOf(shape.terminal), () => terminals.listSessions()),
    'terminals.create': define(t.object({ projectId: t.optional(t.nullable(id), null), cwd: t.optional(t.nullable(absolute), null), shell: t.optional(t.nullable(t.string({ max: 1024 })), null), name: t.optional(t.nullable(name), null), cols: t.optional(size.cols, 80), rows: t.optional(size.rows, 24) }), shape.terminal, openSession),
    'terminals.createForContainer': define(t.object({ containerId: reference, cols: t.optional(size.cols, 80), rows: t.optional(size.rows, 24) }), shape.terminal, ({ containerId, cols, rows }) => containerShell(containerId, { cols, rows })),
    'terminals.createForService': define(t.object({ composeId: id, service: name }), shape.terminal, async ({ composeId, service }) => containerShell((await compose.serviceContainer(composeId, service)).id, {})),
    'terminals.attach': define(byId, shape.anything, ({ id: sessionId }) => terminals.attach(sessionId)),
    'terminals.detach': define(byId, shape.flag, ({ id: sessionId }) => {
      terminals.detach(sessionId);
      return true;
    }),
    'terminals.write': define(t.object({ id, data: t.string({ max: 1_048_576 }) }), shape.flag, ({ id: sessionId, data }) => {
      terminals.writeInput(sessionId, data);
      return true;
    }),
    'terminals.acknowledge': define(t.object({ id, count: t.integer({ min: 0, max: 100_000_000 }) }), shape.flag, ({ id: sessionId, count }) => {
      terminals.acknowledge(sessionId, count);
      return true;
    }),
    'terminals.resize': define(t.object({ id, ...size }), shape.flag, ({ id: sessionId, cols, rows }) => {
      terminals.resizeSession(sessionId, cols, rows);
      return true;
    }),
    'terminals.rename': define(t.object({ id, name }), shape.terminal, ({ id: sessionId, name: label }) => terminals.renameSession(sessionId, label)),
    'terminals.status': define(byId, shape.terminal, ({ id: sessionId }) => terminals.getSessionStatus(sessionId)),
    'terminals.close': define(byId, shape.anything, ({ id: sessionId }) => terminals.closeSession(sessionId)),
    'terminals.previous': define(none, shape.listOf(shape.anything), () => terminals.previousSessions()),
    'terminals.forgetPrevious': define(none, shape.flag, () => terminals.forgetPrevious()),
    'terminals.layout': define(none, shape.nullable(shape.anything), () => settings.read('terminal.layout')),
    'terminals.saveLayout': define(t.object({ layout: t.any() }), shape.flag, ({ layout }) => {
      if (JSON.stringify(layout ?? null).length > 100_000) throw validationError('The layout is too large.');
      settings.write('terminal.layout', layout ?? null);
      return true;
    }),

    'docker.status': define(t.object({ refresh: t.optional(t.boolean(), false) }), shape.dockerStatus, (request) => docker.getConnectionStatus(request)),
    'docker.contexts': define(none, shape.listOf(shape.anything), () => docker.listContexts()),
    'docker.diskUsage': define(none, shape.listOf(shape.anything), () => docker.getDiskUsage()),
    'docker.stats': define(none, shape.anything, () => docker.getContainerMetrics()),
    'containers.list': define(none, shape.listOf(shape.container), () => docker.listContainers({ refresh: true })),
    'containers.inspect': define(t.object({ id: reference }), shape.container, ({ id: containerId }) => docker.inspectContainer(containerId)),
    'containers.reveal': define(t.object({ id: reference, name: t.string({ min: 1, max: 300 }) }), shape.string, ({ id: containerId, name: variable }) => docker.revealEnvironment(containerId, variable)),
    ...Object.fromEntries(['start', 'stop', 'restart', 'pause', 'unpause'].map((action) => [`containers.${action}`, define(t.object({ id: reference }), shape.container, ({ id: containerId }) => docker[`${action}Container`](containerId))])),
    'containers.execute': define(t.object({ id: reference, line: commandLine }), shape.job, ({ id: containerId, line }) => docker.executeInContainer(containerId, words(line))),
    'containers.remove': guarded(t.object({ id: reference, force: t.optional(t.boolean(), false) }), shape.done, ({ id: containerId, force }) => docker.describeContainerRemoval(containerId, { force }), ({ id: containerId, force }) => docker.removeContainer(containerId, { force })),
    'images.list': define(none, shape.listOf(shape.image), () => docker.listImages()),
    'images.inspect': define(t.object({ id: reference }), shape.anything, ({ id: imageId }) => docker.inspectImage(imageId)),
    'images.pull': define(t.object({ name: reference }), shape.job, ({ name: imageName }) => docker.pullImage(imageName)),
    'images.build': define(t.object({ projectId: id, directory: t.optional(t.string({ max: 4096 }), ''), dockerfile: t.optional(t.nullable(t.string({ max: 4096 })), null), tag: reference, buildArguments: t.optional(t.array(t.string({ max: 4096, pattern: /^[A-Za-z_]\w*=/, label: 'must look like NAME=value' }), { max: 50 }), []), noCache: t.optional(t.boolean(), false) }), shape.job, ({ projectId, directory, ...options }) => docker.buildImage({ ...options, directory: path.resolve(projects.getProject(projectId).path, directory || '.') })),
    'images.remove': guarded(t.object({ id: reference }), shape.done, ({ id: imageId }) => docker.describeImageRemoval(imageId), ({ id: imageId }) => docker.removeImage(imageId)),
    'images.prune': guarded(t.object({ scope: t.oneOf(['dangling', 'unused']) }), shape.job, (request) => docker.describeImagePrune(request), (request) => docker.pruneImages(request)),
    'volumes.list': define(none, shape.listOf(shape.volume), () => docker.listVolumes()),
    'volumes.inspect': define(t.object({ name: reference }), shape.volume, ({ name: volume }) => docker.inspectVolume(volume)),
    'volumes.create': define(t.object({ name: reference, driver: t.optional(reference, 'local') }), shape.volume, (request) => docker.createVolume(request)),
    'volumes.remove': guarded(t.object({ name: reference }), shape.done, ({ name: volume }) => docker.describeVolumeRemoval(volume), ({ name: volume }) => docker.removeVolume(volume)),
    'networks.list': define(none, shape.listOf(shape.network), () => docker.listNetworks()),
    'networks.inspect': define(t.object({ id: reference }), shape.network, ({ id: networkId }) => docker.inspectNetwork(networkId)),
    'networks.create': define(t.object({ name: reference, driver: t.optional(reference, 'bridge'), subnet: t.optional(t.nullable(t.string({ max: 50, pattern: /^[\da-fA-F.:]+\/\d{1,3}$/, label: 'must look like 10.5.0.0/16' })), null), internal: t.optional(t.boolean(), false) }), shape.network, (request) => docker.createNetwork(request)),
    'networks.connect': define(t.object({ id: reference, containerId: reference }), shape.network, ({ id: networkId, containerId }) => docker.connectNetwork(networkId, containerId)),
    'networks.disconnect': define(t.object({ id: reference, containerId: reference }), shape.network, ({ id: networkId, containerId }) => docker.disconnectNetwork(networkId, containerId)),
    'networks.remove': guarded(t.object({ id: reference }), shape.done, ({ id: networkId }) => docker.describeNetworkRemoval(networkId), ({ id: networkId }) => docker.removeNetwork(networkId)),

    'compose.list': define(t.object({ projectId: t.optional(t.nullable(id), null) }), shape.listOf(shape.composeProject), ({ projectId }) => compose.listComposeProjects(projectId)),
    'compose.discover': define(t.object({ projectId: id }), shape.listOf(shape.composeProject), ({ projectId }) => compose.discoverComposeProjects(projectId)),
    'compose.update': define(t.object({ id, projectName: t.optional(t.nullable(t.string({ max: 200 }))), activeProfiles: t.optional(t.array(name, { max: 50 })) }), shape.composeProject, ({ id: composeId, ...changes }) => compose.updateComposeProject(composeId, changes)),
    'compose.services': define(byId, shape.listOf(shape.anything), ({ id: composeId }) => compose.listComposeServices(composeId)),
    'compose.validate': define(byId, shape.anything, ({ id: composeId }) => compose.validateComposeFile(composeId)),
    'compose.configuration': define(byId, shape.string, ({ id: composeId }) => compose.getConfiguration(composeId)),
    'compose.run': define(t.object({ id, action: t.oneOf(COMPOSE_ACTIONS.filter((action) => action !== 'down')), services, profiles }), shape.job, ({ id: composeId, action, ...options }) => compose.runAction(composeId, action, options)),
    'compose.execute': define(t.object({ id, service: name, line: commandLine }), shape.job, ({ id: composeId, service, line }) => compose.execute(composeId, service, words(line))),
    'compose.down': guarded(byId, shape.job, ({ id: composeId }) => compose.describeDown(composeId), ({ id: composeId }) => compose.runAction(composeId, 'down')),

    'jobs.list': define(none, shape.listOf(shape.job), () => jobs.list()),
    'jobs.get': define(byId, shape.job, ({ id: jobId }) => jobs.get(jobId)),
    'jobs.cancel': define(byId, shape.job, ({ id: jobId }) => jobs.cancel(jobId)),

    'environments.list': define(none, shape.listOf(shape.environment), () => orchestration.listEnvironments()),
    'environments.get': define(byId, shape.environment, async ({ id: environmentId }) => {
      await orchestration.refreshInfrastructure(environmentId).catch(() => {});
      return orchestration.getEnvironment(environmentId);
    }),
    'environments.create': define(t.object({ environment: environmentInput }), shape.environment, ({ environment }) => orchestration.createEnvironment(environment)),
    'environments.update': define(t.object({ id, environment: environmentInput }), shape.environment, ({ id: environmentId, environment }) => orchestration.updateEnvironment(environmentId, environment)),
    'environments.remove': guarded(byId, shape.done, ({ id: environmentId }) => ({ title: `Delete “${orchestration.getEnvironment(environmentId).name}”?`, consequences: ['The environment, its dependencies and its profiles are deleted.', 'Projects, run configurations, containers and volumes are kept.'] }), ({ id: environmentId }) => orchestration.removeEnvironment(environmentId)),
    'environments.validate': define(byId, shape.anything, ({ id: environmentId }) => orchestration.validateEnvironment(environmentId)),
    'environments.graph': define(byId, shape.anything, ({ id: environmentId }) => orchestration.getDependencyGraph(environmentId)),
    'environments.status': define(byId, shape.environmentStatus, ({ id: environmentId }) => orchestration.getEnvironmentStatus(environmentId)),
    'environments.start': define(t.object({ id, ...startOptions }), shape.environmentStatus, ({ id: environmentId, ...options }) => orchestration.startEnvironment(environmentId, options)),
    'environments.stop': define(t.object({ id, componentIds: ids }), shape.environmentStatus, ({ id: environmentId, componentIds }) => orchestration.stopEnvironment(environmentId, { componentIds })),
    'environments.restart': define(t.object({ id, ...startOptions }), shape.environmentStatus, ({ id: environmentId, ...options }) => orchestration.restartEnvironment(environmentId, options)),
    'environments.retry': define(t.object({ id, ignorePorts: t.optional(t.boolean(), false) }), shape.environmentStatus, ({ id: environmentId, ignorePorts }) => orchestration.retryFailed(environmentId, { ignorePorts })),
    'environments.reveal': define(t.object({ id, componentId: t.optional(t.nullable(id), null), name: t.string({ min: 1, max: 300 }) }), shape.nullable(shape.string), ({ id: environmentId, componentId, name: variable }) => orchestration.revealVariable(environmentId, componentId, variable)),

    'monitoring.system': define(none, shape.anything, () => monitoring.getSystemMetrics()),
    'monitoring.processes': define(none, shape.listOf(shape.anything), () => monitoring.getProcessMetrics()),
    'monitoring.ports': define(none, shape.listOf(shape.port), () => monitoring.getActivePorts()),
    'monitoring.port': define(t.object({ port: t.integer({ min: 1, max: 65_535 }) }), shape.anything, ({ port }) => monitoring.inspectPort(port)),
    'monitoring.health': define(none, shape.listOf(shape.anything), () => monitoring.getServiceHealth()),
    'monitoring.releasePort': guarded(t.object({ port: t.integer({ min: 1, max: 65_535 }), pid: t.integer({ min: 2, max: 2 ** 31 }) }), shape.anything, describePortRelease, async ({ port, pid }) => {
      await describePortRelease({ port, pid });
      return workspace.endProcess(pid);
    }),

    'logs.read': define(t.object({ ...logSource, limit }), shape.listOf(shape.logLine), ({ limit: count, ...source }) => logCenter.read(source, count)),
    'logs.follow': define(t.object({ ...logSource, limit }), shape.anything, ({ limit: count, ...source }) => logCenter.follow(source, count)),
    'logs.unfollow': define(t.object({ followId: id }), shape.flag, ({ followId }) => logCenter.unfollow(followId)),
    'logs.export': define(t.object({ ...logSource, name: t.optional(t.string({ max: 200 }), 'log') }), shape.nullable(shape.anything), async ({ name: label, ...source }) => {
      const { exportFormat } = settings.get('logs');
      const text = await logCenter.export(source, { format: exportFormat });
      return host.saveFile({ name: `${label.replace(/[^\w.-]+/g, '-').slice(0, 80) || 'log'}.${exportFormat === 'json' ? 'json' : 'log'}`, text });
    }),
    'activity.list': define(t.object({ limit: t.optional(t.integer({ min: 1, max: 1000 }), 100), severity: t.optional(t.nullable(t.oneOf(['info', 'success', 'warning', 'error'])), null) }), shape.listOf(shape.activity), (request) => activity.list(request)),
    'activity.clear': define(none, shape.flag, () => activity.clear()),
    'notifications.list': define(t.object({ unreadOnly: t.optional(t.boolean(), false) }), shape.listOf(shape.notification), (request) => notifications.list(request)),
    'notifications.markRead': define(t.object({ id: t.optional(t.nullable(id), null) }), shape.anything, ({ id: notificationId }) => notifications.markRead(notificationId)),
    'notifications.dismiss': define(t.object({ id: t.optional(t.nullable(id), null) }), shape.anything, ({ id: notificationId }) => notifications.dismiss(notificationId)),

    'settings.get': define(none, shape.anything, async () => ({ values: settings.all(), secretStore: { ...(await secrets.status()), name: workspace.platform.secretStore }, platform: { id: workspace.platform.id, fileManager: workspace.platform.fileManager }, dataDirectory: workspace.dataDir })),
    'settings.update': define(t.object({ category: t.oneOf(Object.keys(SETTINGS)), changes: t.record(t.any(), { max: 50 }) }), shape.anything, ({ category, changes }) => settings.update(category, changes)),
    'settings.reset': define(t.object({ category: t.oneOf(Object.keys(SETTINGS)) }), shape.anything, ({ category }) => settings.reset(category)),
  };
}
