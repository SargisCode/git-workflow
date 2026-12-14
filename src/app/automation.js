import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseCommandLine } from '../engine/command-runner.js';
import { writeAtomic } from '../staging/directory.js';
import { ConfigError, UsageError } from '../utils/errors.js';

const VERSION = 1;
export const CHECK_STAGES = Object.freeze(['pre-commit', 'pre-push']);
export const CHECK_KINDS = Object.freeze(['command', 'protected-branch', 'max-file-size', 'forbidden-text']);
export const STEP_KINDS = Object.freeze(['command', 'fetch', 'pull', 'push', 'checks']);
export const TEMPLATE_FIELDS = Object.freeze(['type', 'scope', 'description', 'body', 'footer']);
const KINDS = Object.freeze({ command: 'commands', check: 'checks', workflow: 'workflows', template: 'templates' });
const MAX_ITEMS = 200;

const text = (value, what, { max = 200, required = true, multiline = false } = {}) => {
  if (value === undefined || value === null || value === '') {
    if (required) throw new UsageError(`Enter ${what}.`);
    return '';
  }
  if (typeof value !== 'string') throw new UsageError(`${what[0].toUpperCase()}${what.slice(1)} must be text.`);
  const clean = multiline ? value.replace(/\r\n/g, '\n') : value.trim();
  if (!clean.trim() && required) throw new UsageError(`Enter ${what}.`);
  if (clean.length > max) throw new UsageError(`${what[0].toUpperCase()}${what.slice(1)} is longer than ${max} characters.`);
  if (/\0/.test(clean) || (!multiline && /[\r\n]/.test(clean))) throw new UsageError(`${what[0].toUpperCase()}${what.slice(1)} must be a single line without control characters.`);
  return clean;
};

const id = (value) => (typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : randomUUID());

export function normalizeCommand(input = {}) {
  const shell = input.shell === true;
  const command = {
    id: id(input.id),
    name: text(input.name, 'a name for the command', { max: 80 }),
    shell,
    argv: null,
    script: null,
    directory: '',
    timeoutSeconds: 600,
  };
  if (shell) {
    command.script = text(input.script ?? input.line, 'the shell command', { max: 2000 });
  } else {
    const argv = Array.isArray(input.argv) ? input.argv : parseCommandLine(text(input.line, 'the command', { max: 2000 }));
    if (!argv.length || argv.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) throw new UsageError('Enter the command.');
    command.argv = argv;
  }
  const directory = text(input.directory, 'the folder', { required: false, max: 300 }).replaceAll('\\', '/').replace(/^(\.\/)+/, '').replace(/\/$/, '');
  if (directory && (path.posix.isAbsolute(directory) || /^[A-Za-z]:/.test(directory) || path.posix.normalize(directory).split('/').includes('..'))) throw new UsageError('The folder must be inside the repository.');
  command.directory = directory;
  const timeout = input.timeoutSeconds === undefined || input.timeoutSeconds === null || input.timeoutSeconds === '' ? 600 : Number(input.timeoutSeconds);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) throw new UsageError('The time limit must be between 1 and 3600 seconds.');
  command.timeoutSeconds = timeout;
  return command;
}

export function normalizeCheck(input = {}, commands = []) {
  const check = {
    id: id(input.id),
    name: text(input.name, 'a name for the check', { max: 80 }),
    stage: input.stage,
    kind: input.kind,
    enabled: input.enabled !== false,
    blocking: input.blocking !== false,
  };
  if (!CHECK_STAGES.includes(check.stage)) throw new UsageError('Choose whether the check runs before commits or before pushes.');
  if (!CHECK_KINDS.includes(check.kind)) throw new UsageError('Choose the kind of check.');
  if (check.kind === 'command') {
    if (!commands.some((command) => command.id === input.commandId)) throw new UsageError('Choose one of the saved commands.');
    check.commandId = input.commandId;
  } else if (check.kind === 'protected-branch') {
    const branches = (Array.isArray(input.branches) ? input.branches : String(input.branches ?? '').split(',')).map((entry) => String(entry).trim()).filter(Boolean);
    if (!branches.length || branches.some((entry) => entry.length > 200 || /[\s\0~^:?[\\]/.test(entry))) throw new UsageError('Enter branch names separated by commas, for example: main, release/*.');
    check.branches = branches;
  } else if (check.kind === 'max-file-size') {
    const limit = Number(input.limitKb);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10 * 1024 * 1024) throw new UsageError('Enter the size limit in KB, a whole number.');
    check.limitKb = limit;
  } else {
    check.text = text(input.text, 'the text to look for', { max: 200 });
  }
  return check;
}

export function normalizeWorkflow(input = {}, commands = []) {
  const steps = Array.isArray(input.steps) ? input.steps : [];
  if (!steps.length) throw new UsageError('Add at least one step.');
  if (steps.length > 50) throw new UsageError('A workflow has at most 50 steps.');
  return {
    id: id(input.id),
    name: text(input.name, 'a name for the workflow', { max: 80 }),
    continueOnFailure: input.continueOnFailure === true,
    steps: steps.map((step) => {
      if (!STEP_KINDS.includes(step?.kind)) throw new UsageError('A step has an unknown kind.');
      if (step.kind === 'command') {
        if (!commands.some((command) => command.id === step.commandId)) throw new UsageError('A step runs a command that does not exist.');
        return { kind: 'command', commandId: step.commandId };
      }
      if (step.kind === 'checks') {
        if (!CHECK_STAGES.includes(step.stage)) throw new UsageError('Choose which checks the step runs.');
        return { kind: 'checks', stage: step.stage };
      }
      return { kind: step.kind };
    }),
  };
}

export function normalizeTemplate(input = {}) {
  const template = { id: id(input.id), name: text(input.name, 'a name for the template', { max: 80 }) };
  template.type = text(input.type, 'the type', { required: false, max: 30 });
  template.scope = text(input.scope, 'the scope', { required: false, max: 60 });
  template.description = text(input.description, 'the summary', { required: false, max: 200 });
  template.body = text(input.body, 'the description', { required: false, max: 5000, multiline: true });
  template.footer = text(input.footer, 'the references', { required: false, max: 2000, multiline: true });
  if (TEMPLATE_FIELDS.every((field) => !template[field].trim())) throw new UsageError('Fill in at least one part of the template.');
  return template;
}

export function ticketFrom(branch) {
  return /\b([A-Z][A-Z0-9]+-\d+)\b/.exec(branch ?? '')?.[1] ?? /(?:^|\/)(\d{2,})(?:[-_]|$)/.exec(branch ?? '')?.[1] ?? '';
}

export function fillTemplate(template, { branch = '' } = {}) {
  const values = { branch: branch ?? '', ticket: ticketFrom(branch) };
  const fill = (value) => value.replace(/\{(branch|ticket)\}/g, (_, key) => values[key]);
  return Object.fromEntries(TEMPLATE_FIELDS.map((field) => [field, fill(template[field] ?? '')]));
}

export function branchMatches(pattern, branch) {
  const expression = new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, '\\$&').replaceAll('*', '.*')}$`);
  return expression.test(branch);
}

export class AutomationStore {
  #file;

  constructor({ home }) {
    this.#file = path.join(home.root, 'config', 'automation.json');
  }

  get file() {
    return this.#file;
  }

  #read() {
    if (!existsSync(this.#file)) return { version: VERSION, templates: [], repositories: {} };
    let data;
    try {
      data = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch (error) {
      throw new ConfigError(`The automation file ${this.#file} is not valid JSON: ${error.message}`);
    }
    const problems = [];
    if (data?.version !== VERSION) problems.push(`"version" must be ${VERSION}`);
    if (!Array.isArray(data?.templates)) problems.push('"templates" must be a list');
    if (!data?.repositories || typeof data.repositories !== 'object' || Array.isArray(data.repositories)) problems.push('"repositories" must be an object');
    else {
      for (const [root, entry] of Object.entries(data.repositories)) {
        for (const key of ['commands', 'checks', 'workflows']) if (!Array.isArray(entry?.[key])) problems.push(`"${key}" of ${root} must be a list`);
      }
    }
    if (problems.length) throw new ConfigError(`The automation file ${this.#file} is invalid.`, { problems });
    return data;
  }

  #write(data) {
    mkdirSync(path.dirname(this.#file), { recursive: true });
    writeAtomic(this.#file, `${JSON.stringify({ version: VERSION, templates: data.templates, repositories: data.repositories }, null, 2)}\n`);
  }

  forRepository(root) {
    const data = this.#read();
    const entry = data.repositories[root] ?? { commands: [], checks: [], workflows: [] };
    return { commands: entry.commands, checks: entry.checks, workflows: entry.workflows, templates: data.templates };
  }

  save(root, kind, input) {
    const key = KINDS[kind];
    if (!key) throw new UsageError('Unknown kind of automation item.');
    const data = this.#read();
    const entry = (data.repositories[root] ??= { commands: [], checks: [], workflows: [] });
    const list = key === 'templates' ? data.templates : entry[key];
    const item =
      kind === 'command' ? normalizeCommand(input)
      : kind === 'check' ? normalizeCheck(input, entry.commands)
      : kind === 'workflow' ? normalizeWorkflow(input, entry.commands)
      : normalizeTemplate(input);
    if (list.some((other) => other.id !== item.id && other.name.toLowerCase() === item.name.toLowerCase())) throw new UsageError(`There is already one named “${item.name}”.`);
    const index = list.findIndex((other) => other.id === item.id);
    if (index === -1 && list.length >= MAX_ITEMS) throw new UsageError(`At most ${MAX_ITEMS} can be saved.`);
    if (index === -1) list.push(item);
    else list[index] = item;
    this.#write(data);
    return item;
  }

  remove(root, kind, itemId) {
    const key = KINDS[kind];
    if (!key) throw new UsageError('Unknown kind of automation item.');
    const data = this.#read();
    const entry = data.repositories[root] ?? { commands: [], checks: [], workflows: [] };
    const list = key === 'templates' ? data.templates : entry[key];
    const item = list.find((other) => other.id === itemId);
    if (!item) throw new UsageError('It no longer exists.');
    if (kind === 'command') {
      const users = [...entry.checks.filter((check) => check.commandId === itemId).map((check) => `check “${check.name}”`), ...entry.workflows.filter((flow) => flow.steps.some((step) => step.commandId === itemId)).map((flow) => `workflow “${flow.name}”`)];
      if (users.length) throw new UsageError(`“${item.name}” is used by ${users.join(', ')}. Change or delete those first.`);
    }
    const kept = list.filter((other) => other.id !== itemId);
    if (key === 'templates') data.templates = kept;
    else {
      entry[key] = kept;
      data.repositories[root] = entry;
    }
    this.#write(data);
    return item;
  }
}
