import { call } from '../api.js';
import { attempt, confirm, guarded, showProblem, startOrExplain, ws } from './api.js';
import { LIVE } from './store.js';
import { toast } from '../ui.js';

export class WorkspaceActions {
  #app;

  constructor(app) {
    this.#app = app;
  }

  get #general() {
    return this.#app.store.data.settings?.general ?? {};
  }

  get #settings() {
    return this.#app.store.data.settings ?? {};
  }

  async start(configuration, options = {}) {
    const { ok, value } = await startOrExplain(() => ws('executions.start', { configurationId: configuration.id, ...options }), (again) => this.start(configuration, again));
    if (ok && value.terminalSessionId) await this.#app.openTerminal(value.terminalSessionId);
    await this.#app.store.refresh();
    if (ok && this.#app.view === 'runs') await this.#app.openExecution(value.id);
    return ok ? value : null;
  }

  async stop(execution) {
    if (this.#general.confirmStop && !(await confirm({ title: `Stop ${execution.name}?`, description: 'The process and everything it started are asked to quit.', confirmLabel: 'Stop' }))) return;
    await attempt(() => ws('executions.stop', { id: execution.id }));
    await this.#app.store.refresh();
  }

  async terminate(execution) {
    await guarded('executions.terminate', { id: execution.id }, { confirmLabel: 'Force terminate', ask: this.#general.confirmTerminate });
    await this.#app.store.refresh();
  }

  async restart(execution, options = {}) {
    await startOrExplain(() => ws('executions.restart', { id: execution.id, ...options }), (again) => this.restart(execution, again));
    await this.#app.store.refresh();
  }

  cancelRestart(execution) {
    return attempt(() => ws('executions.cancelRestart', { id: execution.id }));
  }

  async startRequired(project) {
    const { configurations, executions } = this.#app.store.data;
    const busy = new Set(executions.filter((entry) => LIVE.has(entry.state)).map((entry) => entry.configurationId));
    const own = configurations.filter((entry) => entry.projectId === project.id && entry.enabled);
    const wanted = own.filter((entry) => entry.isRequired);
    if (!wanted.length) {
      toast('info', 'No configuration is marked as required.', { detail: 'Mark the ones this project needs, then start them together.' });
      return;
    }
    for (const configuration of wanted.filter((entry) => !busy.has(entry.id))) await this.start(configuration);
  }

  async stopAll(projectId = null) {
    const live = this.#app.store.data.executions.filter((entry) => LIVE.has(entry.state) && (!projectId || entry.projectId === projectId));
    if (!live.length) return toast('info', 'Nothing is running.');
    if (!(await confirm({ title: `Stop ${live.length === 1 ? live[0].name : `${live.length} processes`}?`, description: live.map((entry) => entry.name).join(', '), confirmLabel: 'Stop' }))) return undefined;
    const { ok, value } = await attempt(() => ws('executions.stopAll', { projectId }));
    if (ok) for (const failure of value.failed) showProblem(failure);
    return this.#app.store.refresh();
  }

  async openTerminal(options = {}) {
    const { ok, value } = await attempt(() => ws('terminals.create', options));
    if (ok) await this.#app.openTerminal(value.id);
  }

  async containerTerminal(containerId) {
    const { ok, value } = await attempt(() => ws('terminals.createForContainer', { containerId }));
    if (ok) await this.#app.openTerminal(value.id);
  }

  async openInGit(project) {
    try {
      const summary = await call('session.open', { path: project.path });
      await this.#app.adoptSummary(summary);
    } catch (error) {
      showProblem(error);
    }
  }

  openEditor(project, editorId = null) {
    return attempt(() => ws('projects.openEditor', { id: project.id, editorId }), ({ editor }) => `Opened in ${editor}.`);
  }

  async removeProject(project) {
    const { ok } = await guarded('projects.remove', { id: project.id }, { confirmLabel: 'Remove', success: `Removed ${project.name}. Its files were not touched.` });
    if (ok) await this.#app.store.refresh();
    return ok;
  }

  async relocateProject(project) {
    const { ok, value } = await attempt(() => ws('projects.choose', { purpose: 'relocate', current: project.path }));
    if (!ok || !value) return;
    await attempt(() => ws('projects.relocate', { id: project.id, path: value }), 'Updated the location.');
    await this.#app.store.refresh();
  }

  async startEnvironment(environment, options = {}) {
    await attempt(() => ws('environments.start', { id: environment.id, ...options }));
    await this.#app.store.refresh();
  }

  async stopEnvironment(environment, componentIds = null) {
    if ((this.#settings.environments?.confirmStop || this.#general.confirmStop) && !componentIds && !(await confirm({ title: `Stop ${environment.name}?`, description: 'Its services stop in reverse order. Containers are stopped, never deleted.', confirmLabel: 'Stop' }))) return;
    await attempt(() => ws('environments.stop', { id: environment.id, componentIds }));
    await this.#app.store.refresh();
  }

  async restartEnvironment(environment) {
    await attempt(() => ws('environments.restart', { id: environment.id }));
    await this.#app.store.refresh();
  }

  async retryEnvironment(environment, options = {}) {
    await attempt(() => ws('environments.retry', { id: environment.id, ...options }));
    await this.#app.store.refresh();
  }
}
