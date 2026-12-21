import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { displayCommand } from '../core/command-line.js';
import { json } from '../core/database.js';
import { processError, validationError } from '../core/errors.js';
import { findExecutable } from '../core/executables.js';
import { newId } from '../core/ids.js';
import { t, validate } from '../core/schema.js';
import { variablesSchema } from '../settings/variables.js';
import { readDotenv } from './dotenv.js';
import { healthCheckProblems, healthCheckSchema } from './health.js';

export const CONFIGURATION_TYPES = ['command', 'package-script', 'service', 'task', 'docker', 'custom'];

export const argumentsSchema = t.array(t.string({ max: 32_768 }), { max: 500 });
const executableSchema = t.string({ min: 1, max: 4096, pattern: /^[^\r\n]*\S[^\r\n]*$/, label: 'must name one program' });
export const stepSchema = t.object({ executable: executableSchema, arguments: t.optional(argumentsSchema, []) });
const timeout = (max) => t.integer({ min: 0, max });

const FIELDS = {
  name: t.string({ min: 1, max: 200 }),
  type: t.oneOf(CONFIGURATION_TYPES),
  executable: executableSchema,
  arguments: argumentsSchema,
  workingDirectory: t.string({ max: 4096 }),
  environmentVariables: variablesSchema,
  environmentFilePath: t.nullable(t.string({ max: 4096 })),
  startupMode: t.oneOf(['interactive', 'non-interactive']),
  restartPolicy: t.object({ mode: t.oneOf(['never', 'on-failure', 'always']), maxRestarts: t.integer({ min: 1, max: 100 }), delay: t.integer({ min: 0, max: 600_000 }) }),
  startupTimeout: timeout(3_600_000),
  shutdownTimeout: timeout(600_000),
  shutdownPolicy: t.oneOf(['inherit', 'stop', 'keep']),
  expectedPorts: t.array(t.integer({ min: 1, max: 65_535 }), { max: 20 }),
  healthCheck: t.nullable(healthCheckSchema),
  preRunCommands: t.array(stepSchema, { max: 20 }),
  postRunCommands: t.array(stepSchema, { max: 20 }),
  allowMultipleInstances: t.boolean(),
  isRequired: t.boolean(),
  enabled: t.boolean(),
};

export const configurationInput = t.object(Object.fromEntries(Object.entries(FIELDS).map(([key, type]) => [key, ['name', 'executable'].includes(key) ? type : t.optional(type)])));
export const configurationChanges = t.object(Object.fromEntries(Object.entries(FIELDS).map(([key, type]) => [key, t.optional(type)])));

const JSON_COLUMNS = { arguments: 'arguments', environmentVariables: 'environment_variables', restartPolicy: 'restart_policy', expectedPorts: 'expected_ports', healthCheck: 'health_check', preRunCommands: 'pre_run', postRunCommands: 'post_run' };
const TEXT_COLUMNS = { name: 'name', type: 'type', executable: 'executable', workingDirectory: 'working_directory', environmentFilePath: 'environment_file_path', startupMode: 'startup_mode', startupTimeout: 'startup_timeout', shutdownTimeout: 'shutdown_timeout', shutdownPolicy: 'shutdown_policy' };
const FLAG_COLUMNS = { allowMultipleInstances: 'allow_multiple_instances', isRequired: 'is_required', enabled: 'enabled' };

export class RunConfigurationService {
  #db;
  #events;
  #projects;
  #settings;
  #variables;
  #secrets;
  #env;

  constructor({ db, events, projects, settings, variables, secrets, env }) {
    this.#db = db;
    this.#events = events;
    this.#projects = projects;
    this.#settings = settings;
    this.#variables = variables;
    this.#secrets = secrets;
    this.#env = env;
  }

  async createConfiguration(projectId, input) {
    this.#projects.getProject(projectId);
    const value = { ...this.#defaults(), ...validate(configurationInput, input, 'The configuration') };
    const id = newId();
    const now = Date.now();
    this.#check(value);
    const variables = await this.#variables.prepare(id, this.#variables.merge(value.environmentVariables, []));
    this.#db.transaction(() => {
      this.#db.insert('run_configurations', { id, project_id: projectId, ...this.#toRow({ ...value, environmentVariables: variables.stored }), created_at: now, updated_at: now });
      variables.commit();
    });
    return this.#changed('configuration.created', id);
  }

  async updateConfiguration(id, input) {
    const current = this.#raw(id);
    const changes = validate(configurationChanges, input, 'The configuration');
    const value = { ...current, ...changes };
    this.#check(value);
    const variables = changes.environmentVariables ? await this.#variables.prepare(id, this.#variables.merge(changes.environmentVariables, current.environmentVariables)) : null;
    this.#db.transaction(() => {
      this.#db.update('run_configurations', id, { ...this.#toRow({ ...changes, ...(variables ? { environmentVariables: variables.stored } : {}) }), updated_at: Date.now() });
      variables?.commit();
    });
    return this.#changed('configuration.updated', id);
  }

  duplicateConfiguration(id) {
    const row = this.#row(id);
    const copy = newId();
    const now = Date.now();
    this.#db.transaction(() => {
      this.#db.insert('run_configurations', { ...row, id: copy, name: `${row.name} copy`, created_at: now, updated_at: now });
      this.#secrets.copy(id, copy);
    });
    return this.#changed('configuration.created', copy);
  }

  deleteConfiguration(id) {
    const configuration = this.getConfiguration(id);
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM run_configurations WHERE id = ?', [id]);
      this.#secrets.forget(id);
    });
    this.#events.publish('configuration.deleted', { source: { kind: 'configuration', id, name: configuration.name }, payload: { configurationId: id, projectId: configuration.projectId } });
    return { deleted: true };
  }

  forgetProject(projectId) {
    for (const row of this.#db.all('SELECT id FROM run_configurations WHERE project_id = ?', [projectId])) this.#secrets.forget(row.id);
  }

  getConfiguration(id) {
    return this.#present(this.#raw(id));
  }

  listConfigurations(projectId = null) {
    const rows = projectId ? this.#db.all('SELECT * FROM run_configurations WHERE project_id = ? ORDER BY name COLLATE NOCASE', [projectId]) : this.#db.all('SELECT * FROM run_configurations ORDER BY name COLLATE NOCASE');
    return rows.map((row) => this.#present(this.#fromRow(row)));
  }

  revealVariable(id, name) {
    return this.#variables.reveal(id, this.#raw(id).environmentVariables, name);
  }

  async validateConfiguration(id) {
    const configuration = this.#raw(id);
    const project = this.#projects.getProject(configuration.projectId);
    const cwd = path.resolve(project.path, configuration.workingDirectory || '.');
    const problems = [];
    const warnings = [];
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) problems.push(`The working directory does not exist: ${cwd}`);
    const found = findExecutable(configuration.executable, { cwd, env: this.#env });
    if (!found.path) problems.push(found.denied ? `${found.denied} is not executable.` : `“${configuration.executable}” was not found on your PATH or in the working directory.`);
    if (configuration.environmentFilePath) {
      try {
        const parsed = readDotenv(path.resolve(cwd, configuration.environmentFilePath));
        problems.push(...parsed.problems);
        warnings.push(...parsed.warnings);
      } catch (error) {
        problems.push(error.message);
      }
    }
    return { valid: problems.length === 0, problems, warnings };
  }

  async executionSpec(id) {
    const configuration = this.#raw(id);
    if (!configuration.enabled) throw processError('configuration-disabled', `“${configuration.name}” is disabled.`, { component: configuration.name, recovery: ['Enable it in its settings.'] });
    const project = this.#projects.getProject(configuration.projectId);
    return { ...configuration, configurationId: id, project: { id: project.id, name: project.name, path: project.path }, cwd: path.resolve(project.path, configuration.workingDirectory || '.'), variables: await this.#variables.resolve(id, configuration.environmentVariables) };
  }

  #defaults() {
    const settings = this.#settings.get('processes');
    return {
      type: 'custom',
      arguments: [],
      workingDirectory: '',
      environmentVariables: [],
      environmentFilePath: null,
      startupMode: 'non-interactive',
      restartPolicy: { mode: settings.restartPolicy, maxRestarts: settings.maxRestarts, delay: 1000 },
      startupTimeout: settings.startupTimeout,
      shutdownTimeout: settings.shutdownTimeout,
      shutdownPolicy: 'inherit',
      expectedPorts: [],
      healthCheck: null,
      preRunCommands: [],
      postRunCommands: [],
      allowMultipleInstances: false,
      isRequired: false,
      enabled: true,
    };
  }

  #check(value) {
    const problems = [];
    if (value.healthCheck) problems.push(...healthCheckProblems(value.healthCheck));
    if (value.startupMode === 'interactive' && value.shutdownPolicy === 'keep') problems.push('An interactive process needs its terminal, so it cannot keep running after Prism quits.');
    if (new Set(value.expectedPorts).size !== value.expectedPorts.length) problems.push('An expected port is listed twice.');
    if (problems.length) throw validationError(problems[0], problems);
  }

  #toRow(value) {
    const row = {};
    for (const [key, column] of Object.entries(TEXT_COLUMNS)) if (value[key] !== undefined) row[column] = value[key];
    for (const [key, column] of Object.entries(JSON_COLUMNS)) if (value[key] !== undefined) row[column] = value[key] === null ? null : JSON.stringify(value[key]);
    for (const [key, column] of Object.entries(FLAG_COLUMNS)) if (value[key] !== undefined) row[column] = Number(value[key]);
    return row;
  }

  #fromRow(row) {
    const value = { id: row.id, projectId: row.project_id, createdAt: row.created_at, updatedAt: row.updated_at };
    for (const [key, column] of Object.entries(TEXT_COLUMNS)) value[key] = row[column];
    for (const [key, column] of Object.entries(JSON_COLUMNS)) value[key] = json(row[column], key === 'healthCheck' ? null : []);
    for (const [key, column] of Object.entries(FLAG_COLUMNS)) value[key] = Boolean(row[column]);
    return value;
  }

  #row(id) {
    const row = this.#db.get('SELECT * FROM run_configurations WHERE id = ?', [id]);
    if (!row) throw processError('configuration-not-found', 'That configuration no longer exists.');
    return row;
  }

  #raw(id) {
    return this.#fromRow(this.#row(id));
  }

  #present(configuration) {
    return { ...configuration, environmentVariables: this.#variables.present(configuration.environmentVariables), command: displayCommand(configuration.executable, configuration.arguments) };
  }

  #changed(type, id) {
    const configuration = this.getConfiguration(id);
    this.#events.publish(type, { source: { kind: 'configuration', id, name: configuration.name }, payload: { configurationId: id, projectId: configuration.projectId } });
    return configuration;
  }
}
