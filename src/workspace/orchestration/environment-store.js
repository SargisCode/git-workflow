import path from 'node:path';
import { json } from '../core/database.js';
import { orchestrationError, validationError } from '../core/errors.js';
import { newId } from '../core/ids.js';
import { t, validate } from '../core/schema.js';
import { argumentsSchema, stepSchema } from '../run/configuration-service.js';
import { healthCheckProblems, healthCheckSchema } from '../run/health.js';
import { variablesSchema } from '../settings/variables.js';
import { findCycle } from './graph.js';

export const COMPONENT_TYPES = ['run', 'compose', 'container', 'command'];
export const REQUIREMENTS = ['started', 'ready', 'completed'];

const id = t.id();

const overridesSchema = t.object({
  variables: t.optional(variablesSchema, []),
  services: t.optional(t.array(t.string({ min: 1, max: 200 }), { max: 100 }), []),
  profiles: t.optional(t.array(t.string({ min: 1, max: 200 }), { max: 50 }), []),
  healthCheck: t.optional(t.nullable(healthCheckSchema), null),
  command: t.optional(t.nullable(t.object({ executable: stepSchema.shape.executable, arguments: t.optional(argumentsSchema, []), workingDirectory: t.optional(t.string({ max: 4096 }), ''), projectId: t.optional(t.nullable(id), null), expectedPorts: t.optional(t.array(t.integer({ min: 1, max: 65_535 }), { max: 20 }), []) })), null),
});

export const environmentInput = t.object({
  name: t.string({ min: 1, max: 200 }),
  description: t.optional(t.string({ max: 2000 }), ''),
  startupPolicy: t.optional(t.object({ onFailure: t.oneOf(['keep', 'stop-started']), timeout: t.integer({ min: 1000, max: 3_600_000 }) }), { onFailure: 'keep', timeout: 120_000 }),
  shutdownPolicy: t.optional(t.oneOf(['stop-all', 'keep-infrastructure']), 'stop-all'),
  exitPolicy: t.optional(t.oneOf(['inherit', 'stop', 'keep']), 'inherit'),
  variables: t.optional(variablesSchema, []),
  components: t.array(t.object({ id, name: t.string({ min: 1, max: 200 }), type: t.oneOf(COMPONENT_TYPES), referenceId: t.optional(t.nullable(t.string({ max: 255 })), null), enabled: t.optional(t.boolean(), true), overrides: t.optional(overridesSchema, { variables: [], services: [], profiles: [], healthCheck: null, command: null }) }), { max: 100 }),
  dependencies: t.optional(t.array(t.object({ sourceId: id, targetId: id, requirement: t.optional(t.oneOf(REQUIREMENTS), 'ready') }), { max: 1000 }), []),
  profiles: t.optional(t.array(t.object({ id: t.optional(t.nullable(id), null), name: t.string({ min: 1, max: 200 }), componentIds: t.array(id, { max: 100 }) }), { max: 50 }), []),
});

export class EnvironmentStore {
  #db;
  #variables;
  #secrets;
  #references;

  constructor({ db, variables, secrets, references }) {
    this.#db = db;
    this.#variables = variables;
    this.#secrets = secrets;
    this.#references = references;
  }

  async create(input) {
    return this.#save(newId(), input, null);
  }

  async update(environmentId, input) {
    return this.#save(environmentId, input, this.raw(environmentId));
  }

  remove(environmentId) {
    const environment = this.raw(environmentId);
    this.#db.transaction(() => {
      for (const owner of [environmentId, ...environment.components.map((component) => component.id)]) this.#secrets.forget(owner);
      this.#db.run('DELETE FROM environments WHERE id = ?', [environmentId]);
    });
    return environment;
  }

  list() {
    return this.#db.all('SELECT id FROM environments ORDER BY name COLLATE NOCASE').map((row) => this.get(row.id));
  }

  get(environmentId) {
    const environment = this.raw(environmentId);
    return {
      ...environment,
      variables: this.#variables.present(environment.variables),
      components: environment.components.map((component) => ({ ...component, missing: !this.#references.exists(component), overrides: { ...component.overrides, variables: this.#variables.present(component.overrides.variables) } })),
      projectIds: [...new Set(environment.components.map((component) => this.#references.projectOf(component)).filter(Boolean))],
    };
  }

  raw(environmentId) {
    const row = this.#db.get('SELECT * FROM environments WHERE id = ?', [environmentId]);
    if (!row) throw orchestrationError('environment-not-found', 'That environment no longer exists.');
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      startupPolicy: json(row.startup_policy, { onFailure: 'keep', timeout: 120_000 }),
      shutdownPolicy: row.shutdown_policy,
      exitPolicy: row.exit_policy,
      variables: json(row.variables, []),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      components: this.#db.all('SELECT * FROM environment_components WHERE environment_id = ? ORDER BY startup_order', [environmentId]).map((entry) => ({
        id: entry.id,
        name: entry.name,
        type: entry.component_type,
        referenceId: entry.component_reference_id,
        startupOrder: entry.startup_order,
        enabled: Boolean(entry.enabled),
        overrides: { variables: [], services: [], profiles: [], healthCheck: null, command: null, ...json(entry.configuration_overrides, {}) },
      })),
      dependencies: this.#db.all('SELECT * FROM dependencies WHERE environment_id = ?', [environmentId]).map((entry) => ({ id: entry.id, sourceId: entry.source_component_id, targetId: entry.target_component_id, requirement: entry.readiness_requirement })),
      profiles: this.#db.all('SELECT * FROM startup_profiles WHERE environment_id = ? ORDER BY name COLLATE NOCASE', [environmentId]).map((entry) => ({ id: entry.id, name: entry.name, componentIds: this.#db.all('SELECT component_id FROM startup_profile_components WHERE profile_id = ?', [entry.id]).map((item) => item.component_id) })),
    };
  }

  revealVariable(environmentId, componentId, name) {
    const environment = this.raw(environmentId);
    if (!componentId) return this.#variables.reveal(environmentId, environment.variables, name);
    const component = environment.components.find((entry) => entry.id === componentId);
    if (!component) throw validationError('That component no longer exists.');
    return this.#variables.reveal(componentId, component.overrides.variables, name);
  }

  resolveVariables(ownerId, variables) {
    return this.#variables.resolve(ownerId, variables);
  }

  validate(environment) {
    const problems = [];
    const names = new Map(environment.components.map((component) => [component.id, component.name]));
    if (!environment.components.length) problems.push({ code: 'empty', message: 'Add at least one component.' });
    const edges = environment.dependencies.map((entry) => ({ source: entry.sourceId, target: entry.targetId }));
    const cycle = findCycle([...names.keys()], edges);
    if (cycle) problems.push({ code: 'circular-dependency', message: `These components wait for each other: ${cycle.map((entry) => names.get(entry)).join(' → ')}.`, componentIds: cycle });
    for (const component of environment.components) {
      if (!this.#references.exists(component)) problems.push({ code: 'missing-reference', message: `“${component.name}” refers to something that no longer exists.`, componentIds: [component.id] });
      if (component.overrides.healthCheck) problems.push(...healthCheckProblems(component.overrides.healthCheck).map((message) => ({ code: 'health-check', message: `${component.name}: ${message}`, componentIds: [component.id] })));
    }
    for (const dependency of environment.dependencies) {
      const source = environment.components.find((entry) => entry.id === dependency.sourceId);
      const target = environment.components.find((entry) => entry.id === dependency.targetId);
      if (target?.enabled && source && !source.enabled) problems.push({ code: 'disabled-dependency', message: `“${target.name}” needs “${source.name}”, which is disabled.`, componentIds: [target.id, source.id] });
    }
    return { valid: problems.length === 0, problems };
  }

  async #save(environmentId, rawInput, current) {
    const input = validate(environmentInput, rawInput, 'The environment');
    const known = new Map((current?.components ?? []).map((component) => [component.id, component]));
    const ids = new Map();
    for (const component of input.components) {
      if (ids.has(component.id)) throw validationError('Two components have the same identifier.');
      ids.set(component.id, known.has(component.id) ? component.id : newId());
      this.#checkComponent(component);
    }
    const resolve = (value) => ids.get(value) ?? this.#unknownComponent();
    const dependencies = this.#dependencies(input, resolve);
    const components = input.components.map((component, index) => ({ ...component, id: ids.get(component.id), startupOrder: index }));
    const cycle = findCycle(components.map((entry) => entry.id), dependencies.map((entry) => ({ source: entry.sourceId, target: entry.targetId })));
    if (cycle) throw orchestrationError('circular-dependency', `These components wait for each other: ${cycle.map((entry) => components.find((component) => component.id === entry).name).join(' → ')}.`, { component: input.name, recovery: ['Remove one of these dependencies.'] });
    const variables = await this.#variables.prepare(environmentId, this.#variables.merge(input.variables, current?.variables ?? []));
    const prepared = [];
    for (const component of components) {
      const previous = known.get(component.id)?.overrides.variables ?? [];
      prepared.push({ component, variables: await this.#variables.prepare(component.id, this.#variables.merge(component.overrides.variables, previous)) });
    }
    const now = Date.now();
    const row = { name: input.name.trim(), description: input.description, startup_policy: JSON.stringify(input.startupPolicy), shutdown_policy: input.shutdownPolicy, exit_policy: input.exitPolicy, variables: JSON.stringify(variables.stored), updated_at: now };
    this.#db.transaction(() => {
      if (current) this.#db.update('environments', environmentId, row);
      else this.#db.insert('environments', { id: environmentId, ...row, created_at: now });
      variables.commit();
      this.#replaceComponents(environmentId, prepared, known);
      this.#replaceRelations(environmentId, dependencies, input.profiles, resolve);
    });
    return this.get(environmentId);
  }

  #replaceComponents(environmentId, prepared, known) {
    const kept = new Set(prepared.map(({ component }) => component.id));
    for (const componentId of known.keys()) {
      if (kept.has(componentId)) continue;
      this.#secrets.forget(componentId);
      this.#db.run('DELETE FROM environment_components WHERE id = ?', [componentId]);
    }
    for (const { component, variables } of prepared) {
      const row = { name: component.name.trim(), component_type: component.type, component_reference_id: component.referenceId, startup_order: component.startupOrder, enabled: Number(component.enabled), configuration_overrides: JSON.stringify({ ...component.overrides, variables: variables.stored }) };
      if (known.has(component.id)) this.#db.update('environment_components', component.id, row);
      else this.#db.insert('environment_components', { id: component.id, environment_id: environmentId, ...row });
      variables.commit();
    }
  }

  #replaceRelations(environmentId, dependencies, profiles, resolve) {
    this.#db.run('DELETE FROM dependencies WHERE environment_id = ?', [environmentId]);
    for (const entry of dependencies) this.#db.insert('dependencies', { id: newId(), environment_id: environmentId, source_component_id: entry.sourceId, target_component_id: entry.targetId, readiness_requirement: entry.requirement });
    const owned = new Set(this.#db.all('SELECT id FROM startup_profiles WHERE environment_id = ?', [environmentId]).map((entry) => entry.id));
    this.#db.run('DELETE FROM startup_profiles WHERE environment_id = ?', [environmentId]);
    for (const profile of profiles) {
      const profileId = profile.id && owned.delete(profile.id) ? profile.id : newId();
      this.#db.insert('startup_profiles', { id: profileId, environment_id: environmentId, name: profile.name.trim() });
      for (const componentId of new Set(profile.componentIds.map(resolve))) this.#db.insert('startup_profile_components', { profile_id: profileId, component_id: componentId });
    }
  }

  #dependencies(input, resolve) {
    const unique = new Map();
    for (const entry of input.dependencies) {
      if (entry.sourceId === entry.targetId) throw orchestrationError('circular-dependency', 'A component cannot depend on itself.');
      const dependency = { sourceId: resolve(entry.sourceId), targetId: resolve(entry.targetId), requirement: entry.requirement };
      unique.set(`${dependency.sourceId}>${dependency.targetId}`, dependency);
    }
    return [...unique.values()];
  }

  #checkComponent(component) {
    if (component.type === 'command') {
      const command = component.overrides.command;
      if (!command) throw validationError(`Enter a command for “${component.name}”.`);
      if (!command.projectId && !path.isAbsolute(command.workingDirectory)) throw validationError(`Choose a project or an absolute working directory for “${component.name}”.`);
    } else if (!component.referenceId) throw validationError(`Choose what “${component.name}” starts.`);
  }

  #unknownComponent() {
    throw validationError('A dependency or profile refers to a component that is not part of the environment.');
  }
}
