import path from 'node:path';
import { Database } from './core/database.js';
import { EventBus } from './core/events.js';
import { JobService } from './core/jobs.js';
import { ComposeService } from './docker/compose-service.js';
import { DockerCli } from './docker/docker-cli.js';
import { DockerService } from './docker/docker-service.js';
import { createOperations } from './ipc/operations.js';
import { OperationRouter } from './ipc/router.js';
import { ActivityService } from './monitoring/activity-service.js';
import { LogCenter } from './monitoring/log-center.js';
import { MonitoringService } from './monitoring/monitoring-service.js';
import { NotificationService } from './monitoring/notification-service.js';
import { EnvironmentStore } from './orchestration/environment-store.js';
import { OrchestrationService } from './orchestration/orchestration-service.js';
import { createPlatform } from './platform/index.js';
import { ProcessControl } from './platform/process-control.js';
import { ProjectDiscovery } from './projects/discovery.js';
import { EditorService } from './projects/editors.js';
import { ProjectService } from './projects/project-service.js';
import { ProjectView } from './projects/project-view.js';
import { RunConfigurationService } from './run/configuration-service.js';
import { LogStore } from './run/log-store.js';
import { PortService } from './run/port-service.js';
import { ProcessService } from './run/process-service.js';
import { Supervisor } from './run/supervisor.js';
import { SecretService } from './settings/secret-service.js';
import { SettingsService } from './settings/settings-service.js';
import { VariableStore } from './settings/variables.js';
import { TerminalService } from './terminal/terminal-service.js';

const noCipher = { status: async () => ({ available: false, reason: null }) };

export class DeveloperWorkspace {
  constructor({ dataDir, env = process.env, pty = null, yaml, cipher = noCipher, host = {}, execPath = process.execPath, platform = createPlatform({ env }), onError = () => {} }) {
    this.dataDir = path.join(dataDir, 'workspace');
    this.platform = platform;
    this.db = new Database({ file: path.join(this.dataDir, 'workspace.db') });
    this.events = new EventBus({ onError });
    const { db, events } = this;
    this.control = new ProcessControl({ platform });
    this.settings = new SettingsService({ db, events });
    const { settings, control } = this;
    this.activity = new ActivityService({ db, events });
    this.secrets = new SecretService({ db, cipher });
    const variables = new VariableStore({ secrets: this.secrets });
    const discovery = new ProjectDiscovery({ yaml, platform: platform.id });
    this.projects = new ProjectService({ db, events, discovery, settings });
    this.editors = new EditorService({ settings, env, platform: platform.id });
    this.configurations = new RunConfigurationService({ db, events, projects: this.projects, settings, variables, secrets: this.secrets, env });
    this.terminals = new TerminalService({ db, events, settings, platform, control, pty, env });
    this.ports = new PortService({ platform });
    this.jobs = new JobService({ events, control, platform });
    const cli = new DockerCli({ settings, env });
    this.docker = new DockerService({ cli, db, events, jobs: this.jobs, settings, platform });
    this.compose = new ComposeService({ cli, db, jobs: this.jobs, projects: this.projects, discovery, settings, yaml });
    this.processes = new ProcessService({ db, events, settings, platform, control, configurations: this.configurations, terminals: this.terminals, ports: this.ports, logs: new LogStore({ dir: path.join(this.dataDir, 'logs'), settings }), supervisor: new Supervisor({ dir: path.join(this.dataDir, 'supervised'), execPath }), env, containerHealth: (name) => this.docker.containerHealth(name) });
    this.projectView = new ProjectView({ projects: this.projects, configurations: this.configurations, processes: this.processes });
    const store = new EnvironmentStore({ db, variables, secrets: this.secrets, references: this.#references() });
    this.orchestration = new OrchestrationService({ store, events, projects: this.projects, configurations: this.configurations, processes: this.processes, docker: this.docker, compose: this.compose, jobs: this.jobs, env });
    this.monitoring = new MonitoringService({ platform, processes: this.processes, ports: this.ports, docker: this.docker });
    this.notifications = new NotificationService({ db, events, settings, system: host.notify });
    this.logCenter = new LogCenter({ processes: this.processes, jobs: this.jobs, docker: this.docker, compose: this.compose, orchestration: this.orchestration, activity: this.activity, terminals: this.terminals });
    this.router = new OperationRouter({ operations: createOperations(this, host) });
  }

  async start({ monitorDocker = true } = {}) {
    await this.processes.reconcile();
    await this.orchestration.restore();
    this.projects.revalidateAll();
    if (monitorDocker) this.docker.startMonitoring();
  }

  async snapshot() {
    const [projects, executions] = [this.projectView.list(), this.processes.listExecutions({ limit: 200 })];
    return {
      projects,
      executions,
      configurations: this.configurations.listConfigurations(),
      environments: this.orchestration.listEnvironments(),
      docker: this.docker.lastStatus,
      terminals: this.terminals.listSessions(),
      jobs: this.jobs.list(),
      notifications: this.notifications.list({ limit: 100 }),
      activity: this.activity.list({ limit: 60 }),
      settings: this.settings.all(),
    };
  }

  async endProcess(pid) {
    const identity = await this.control.identity(pid);
    const result = identity ? await this.control.stopTree(pid, { grace: 5000, startedAt: identity.startedAt }) : { stopped: true, forced: false };
    return { stopped: result.stopped, forced: result.forced };
  }

  get isIdle() {
    return !this.processes.listExecutions({ activeOnly: true }).length && !this.terminals.listSessions().some((session) => session.status === 'active') && !this.jobs.list().some((job) => job.state === 'running') && !this.orchestration.listEnvironments().some((environment) => environment.status?.busy);
  }

  shutdownNow() {
    this.docker.stopMonitoring();
    this.logCenter.unfollowAll();
    this.processes.shutdownNow();
    this.terminals.shutdownNow();
    this.jobs.shutdownNow();
    this.db.close();
    this.events.clear();
  }

  async shutdown() {
    this.docker.stopMonitoring();
    this.logCenter.unfollowAll();
    await this.orchestration.shutdown();
    const result = await this.processes.shutdown();
    await Promise.allSettled([this.terminals.shutdown(), this.jobs.shutdown()]);
    this.db.close();
    this.events.clear();
    return result;
  }

  #references() {
    const lookup = {
      run: (component) => this.configurations.getConfiguration(component.referenceId).projectId,
      compose: (component) => this.compose.getComposeProject(component.referenceId).projectId,
      container: () => null,
      command: (component) => (component.overrides.command?.projectId ? this.projects.getProject(component.overrides.command.projectId).id : null),
    };
    const projectOf = (component) => lookup[component.type](component);
    return {
      exists: (component) => {
        try {
          projectOf(component);
          return true;
        } catch {
          return false;
        }
      },
      projectOf: (component) => {
        try {
          return projectOf(component);
        } catch {
          return null;
        }
      },
    };
  }
}
