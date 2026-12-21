import { ApiError } from '../api.js';
import { h, icon } from '../dom.js';
import { confirm, dialog, toast } from '../ui.js';

const bridge = () => window.gitWorkflow.workspace;

export class WorkspaceApiError extends ApiError {
  constructor(error) {
    super(error);
    Object.assign(this, { code: error.code, component: error.component, command: error.command, diagnostics: error.diagnostics, recovery: error.recovery ?? [], data: error.data });
  }
}

const unwrap = (response) => {
  if (!response.ok) throw new WorkspaceApiError(response.error);
  return response.value;
};

export async function ws(operation, args = {}, token = null) {
  return unwrap(await bridge().invoke(operation, args, token));
}

export function showProblem(error) {
  const detail = [error.component ? `Affected: ${error.component}` : null, error.hint, ...(error.problems ?? []), ...(error.recovery ?? [])].filter(Boolean).join('\n');
  const log = [error.command ? `$ ${error.command}` : null, error.diagnostics].filter(Boolean).join('\n');
  toast('error', error.message, { detail: detail || undefined, log: log || undefined });
}

export async function attempt(task, success = null) {
  try {
    const value = await task();
    if (success) toast('success', typeof success === 'function' ? success(value) : success);
    return { ok: true, value };
  } catch (error) {
    showProblem(error);
    return { ok: false, error };
  }
}

export async function guarded(operation, args, { confirmLabel = 'Delete', success = null, ask = true } = {}) {
  let preview;
  try {
    preview = unwrap(await bridge().prepare(operation, args));
  } catch (error) {
    showProblem(error);
    return { ok: false };
  }
  if (!ask) return attempt(() => ws(operation, args, preview.token), success);
  const input = preview.typed ? h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off' }) : null;
  const accepted = await dialog({
    title: preview.title,
    body: [
      h('ul', { class: 'ws-consequences' }, preview.consequences.map((text) => h('li', {}, text))),
      input ? h('label', { class: 'field' }, h('span', {}, 'Type ', h('code', { class: 'selectable' }, preview.typed), ' to confirm'), input) : null,
    ],
    initialFocus: input ?? null,
    actions: [
      { label: 'Cancel', value: () => null },
      { label: confirmLabel, primary: true, kind: 'danger filled', disabled: () => Boolean(input) && input.value !== preview.typed, value: () => true },
    ],
  });
  if (!accepted) return { ok: false };
  return attempt(() => ws(operation, args, preview.token), success);
}

export async function startOrExplain(start, retry) {
  try {
    return { ok: true, value: await start() };
  } catch (error) {
    if (error.code !== 'port-occupied') {
      showProblem(error);
      return { ok: false };
    }
    await portConflict(error, retry);
    return { ok: false };
  }
}

async function portConflict(error, retry) {
  const rows = error.data.conflicts.flatMap(({ port, listeners }) => listeners.map((entry) => ({ ...entry, port })));
  const describe = (entry) => {
    if (entry.managed) return `“${entry.owner}”, started by Prism`;
    if (entry.container) return `the container ${entry.container}`;
    return `${entry.process ?? 'an unknown program'}${entry.pid ? ` (PID ${entry.pid})` : ''}`;
  };
  const choice = await dialog({
    title: 'The port is already in use',
    description: 'Nothing was started and nothing was ended.',
    body: h('div', { class: 'ws-conflicts' }, rows.map((entry) => h('div', { class: 'ws-row' }, icon('alert'), h('strong', {}, String(entry.port)), h('span', { class: 'grow' }, 'used by ', describe(entry)), endButton(entry)))),
    initialFocus: null,
    bind: (finish) => {
      closeConflict = finish;
    },
    actions: [
      { label: 'Start anyway', value: () => 'ignore' },
      { label: 'Close', primary: true, value: () => null },
    ],
  });
  if (choice === 'ignore') await retry({ ignorePorts: true });
  if (choice === 'again') await retry({});
}

let closeConflict = () => {};

function endButton(entry) {
  if (!entry.pid || entry.container) return null;
  return h('button', { type: 'button', class: 'btn small danger', onClick: async () => {
    const result = entry.managed ? await attempt(() => ws('executions.stop', { id: entry.executionId })) : await guarded('monitoring.releasePort', { port: entry.port, pid: entry.pid }, { confirmLabel: 'End process' });
    if (result.ok) closeConflict('again');
  } }, entry.managed ? 'Stop it and start' : 'End it and start…');
}

export { confirm };
