import { button, h, icon, replace } from '../dom.js';
import { dialog, toast } from '../ui.js';
import { showProblem, ws } from './api.js';
import { iconButton } from './widgets.js';

export const text = (value = '', props = {}) => h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', value: value ?? '', ...props });
export const number = (value, props = {}) => h('input', { type: 'text', inputmode: 'numeric', value: value === null || value === undefined ? '' : String(value), ...props });
export const check = (value, label, hint = null) => {
  const input = h('input', { type: 'checkbox', checked: Boolean(value) });
  return { input, node: h('label', { class: 'check ws-check' }, input, h('span', {}, label, hint ? h('span', { class: 'ws-sub' }, hint) : null)) };
};
export const choose = (options, value, props = {}) => h('select', props, options.map(([key, label]) => h('option', { value: key, selected: key === value }, label)));
export const field = (label, control, hint = null) => h('label', { class: 'field' }, h('span', {}, label), control, hint ? h('span', { class: 'ws-sub' }, hint) : null);
export const row = (...children) => h('div', { class: 'ws-formrow' }, children);
export const section = (title, open, ...children) => h('details', { class: 'ws-section', open }, h('summary', {}, icon('chevron'), title), h('div', { class: 'ws-section-body' }, children));

export function readNumber(input, label, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback = null, scale = 1 } = {}) {
  const raw = input.value.trim();
  if (!raw && fallback !== null) return fallback;
  const value = Number(raw.replace(',', '.'));
  if (!raw || !Number.isFinite(value) || value * scale < min || value * scale > max) throw new Error(`${label}: enter a number from ${min / scale} to ${max / scale}.`);
  return Math.round(value * scale);
}

export function readPorts(input, label = 'Ports') {
  return input.value.split(/[\s,]+/).filter(Boolean).map((entry) => {
    const port = Number(entry);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${label}: “${entry}” is not a port from 1 to 65535.`);
    return port;
  });
}

export function quote(argument) {
  return /^[\w@%+=:,./-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", String.raw`'\''`)}'`;
}

export const commandText = (executable, args = []) => (executable ? [executable, ...args].map(quote).join(' ') : '');

export const parseCommand = (line) => ws('commands.parse', { line });

export function variablesEditor(variables, { reveal = null } = {}) {
  const list = h('div', { class: 'ws-vars' });
  const entries = [];
  const add = (entry = { name: '', value: '', secret: false, masked: false }) => {
    const item = { original: entry, kept: entry.masked };
    item.name = text(entry.name, { placeholder: 'NAME', class: 'mono', 'aria-label': 'Variable name' });
    item.value = h('input', { type: entry.masked ? 'password' : 'text', value: entry.masked ? '' : entry.value, placeholder: entry.masked ? 'Unchanged' : 'value', class: 'mono', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Variable value', onInput: () => {
      item.kept = false;
    } });
    item.secret = h('input', { type: 'checkbox', checked: entry.secret, onChange: () => {
      item.value.type = item.secret.checked ? 'password' : 'text';
    } });
    const show = iconButton('eye', 'Show or hide the value', async () => {
      if (item.value.type === 'text') {
        item.value.type = 'password';
        return;
      }
      if (item.kept && reveal) {
        try {
          item.value.value = (await reveal(entry.name)) ?? '';
        } catch (error) {
          showProblem(error);
          return;
        }
      }
      item.value.type = 'text';
    }, { kind: 'ghost' });
    item.node = h('div', { class: 'ws-var' }, item.name, item.value, show, h('label', { class: 'check', title: 'Store it encrypted and hide it in logs' }, item.secret, 'Secret'), iconButton('trash', 'Remove the variable', () => {
      entries.splice(entries.indexOf(item), 1);
      item.node.remove();
    }, { kind: 'ghost' }));
    entries.push(item);
    list.append(item.node);
    return item;
  };
  for (const entry of variables) add(entry);
  const node = h('div', { class: 'ws-vars-wrap', 'data-enter': 'local' }, list, h('div', { class: 'ws-actions start' }, button('Add variable', { small: true, iconName: 'plus', onClick: () => add().name.focus() })));
  return {
    node,
    read: () =>
      entries
        .filter((item) => item.name.value.trim())
        .map((item) => {
          const name = item.name.value.trim();
          const unchanged = item.kept && name === item.original.name;
          if (item.kept && !unchanged) throw new Error(`Enter the value of ${name} again, because it was renamed.`);
          if (unchanged && item.original.secret && !item.secret.checked) throw new Error(`Show or re-enter ${name} before you make it a normal variable.`);
          return { name, value: unchanged ? null : item.value.value, secret: item.secret.checked };
        }),
  };
}

export function stepsEditor(steps, placeholder) {
  const area = h('textarea', { rows: '2', class: 'mono', spellcheck: 'false', placeholder });
  area.value = steps.map((step) => commandText(step.executable, step.arguments)).join('\n');
  return { node: area, read: () => Promise.all(area.value.split('\n').map((line) => line.trim()).filter(Boolean).map(parseCommand)) };
}

const HEALTH = [
  ['', 'None'],
  ['process', 'The process keeps running'],
  ['tcp', 'A port accepts connections'],
  ['http', 'A web address answers'],
  ['command', 'A command succeeds'],
  ['docker', 'A container is healthy'],
];

export function healthEditor(value) {
  const current = value ?? {};
  const type = choose(HEALTH, current.type ?? '');
  const host = text(current.host ?? '127.0.0.1');
  const port = number(current.port, { placeholder: '3000' });
  const url = text(current.url ?? '', { placeholder: 'http://localhost:3000/health' });
  const status = number(current.expectedStatus, { placeholder: 'Any below 500' });
  const command = text(commandText(current.executable, current.arguments), { class: 'mono', placeholder: 'curl -f localhost:3000' });
  const code = number(current.expectedExitCode ?? 0);
  const container = text(current.container ?? '', { placeholder: 'Container name' });
  const delay = number((current.initialDelay ?? 0) / 1000);
  const interval = number((current.interval ?? 1000) / 1000);
  const timeout = number((current.timeout ?? 3000) / 1000);
  const attempts = number(current.maxAttempts ?? 60);
  const specific = h('div', { class: 'ws-stack' });
  const common = row(field('First check after (s)', delay), field('Every (s)', interval), field('Give up a check after (s)', timeout), field('Attempts', attempts));
  const update = () => {
    const parts = { tcp: row(field('Host', host), field('Port', port)), http: row(field('Address', url), field('Expected status', status)), command: row(field('Command', command), field('Expected exit code', code)), docker: field('Container', container) };
    replace(specific, parts[type.value] ?? null);
    common.hidden = !type.value;
  };
  type.addEventListener('change', update);
  update();
  return {
    node: h('div', { class: 'ws-stack' }, field('Ready when', type), specific, common),
    read: async () => {
      if (!type.value) return null;
      const base = { type: type.value, initialDelay: readNumber(delay, 'First check', { max: 600_000, scale: 1000 }), interval: readNumber(interval, 'Interval', { min: 100, max: 300_000, scale: 1000 }), timeout: readNumber(timeout, 'Timeout', { min: 100, max: 120_000, scale: 1000 }), maxAttempts: readNumber(attempts, 'Attempts', { min: 1, max: 10_000 }) };
      if (type.value === 'tcp') return { ...base, host: host.value.trim() || '127.0.0.1', port: readNumber(port, 'Health check port', { min: 1, max: 65_535 }) };
      if (type.value === 'http') return { ...base, url: url.value.trim(), ...(status.value.trim() ? { expectedStatus: readNumber(status, 'Expected status', { min: 100, max: 599 }) } : {}) };
      if (type.value === 'command') return { ...base, ...(await parseCommand(command.value)), expectedExitCode: readNumber(code, 'Expected exit code', { max: 255 }) };
      if (type.value === 'docker') return { ...base, container: container.value.trim() };
      return base;
    },
  };
}

export async function form({ title, description = null, body, confirmLabel = 'Save', size = 'wide', submit, extra = [], initialFocus }) {
  const problem = h('div', { class: 'banner error', hidden: true, role: 'alert' });
  let busy = false;
  const run = async () => {
    if (busy) return undefined;
    busy = true;
    problem.hidden = true;
    try {
      const value = await submit();
      return value === undefined ? true : value;
    } catch (error) {
      const details = [...new Set([...(error.problems ?? []), error.hint, ...(error.recovery ?? [])])].filter((entry) => entry && entry !== error.message);
      replace(problem, icon('alert'), h('span', { class: 'grow' }, [error.message, ...details].join(' ')));
      problem.hidden = false;
      problem.scrollIntoView({ block: 'nearest' });
      return undefined;
    } finally {
      busy = false;
    }
  };
  return dialog({ title, description, body: [problem, body], size, initialFocus, actions: [...extra, { label: 'Cancel', value: () => null }, { label: confirmLabel, primary: true, value: run }] });
}

export { toast };
