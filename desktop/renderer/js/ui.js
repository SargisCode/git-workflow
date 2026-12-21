import { button, h, icon } from './dom.js';

const toasts = () => document.getElementById('toasts');
const overlay = () => document.getElementById('overlay-root');

export function toast(kind, title, { detail, log, timeout = kind === 'error' ? 0 : 4500 } = {}) {
  const close = () => node.remove();
  const node = h(
    'div',
    { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    icon({ error: 'alert', success: 'circleCheck' }[kind] ?? 'info'),
    h(
      'div',
      { class: 'toast-body' },
      h('div', { class: 'toast-title' }, title),
      detail ? h('div', { class: 'toast-detail' }, detail) : null,
      log ? h('details', {}, h('summary', {}, 'Show output'), h('pre', {}, log)) : null,
    ),
    h('button', { class: 'toast-close', type: 'button', title: 'Dismiss', onClick: close }, icon('close')),
  );
  const key = JSON.stringify([kind, title, detail ?? null]);
  node.dataset.key = key;
  [...toasts().children].find((other) => other.dataset.key === key)?.remove();
  toasts().append(node);
  while (toasts().children.length > 4) toasts().firstChild.remove();
  if (timeout) setTimeout(close, timeout);
  return node;
}

export function showError(error) {
  const detail = [error.hint, ...(error.problems ?? [])].filter(Boolean).join('\n');
  toast(error.category === 'cancelled' ? 'info' : 'error', error.message, { detail, timeout: error.category === 'cancelled' ? 6000 : 0 });
}

export function showResult(result, success) {
  const lines = (result.lines ?? []).filter((line) => line.text && line.level !== 'git');
  const git = (result.lines ?? []).filter((line) => line.level === 'git').map((line) => line.text).join('\n');
  const log = [git, result.details].filter(Boolean).join('\n').trim();
  if (result.ok) {
    const main = lines.findLast((line) => line.level === 'success') ?? lines.at(-1);
    toast('success', main?.text ?? success, { log: log || undefined });
    return true;
  }
  const failure = lines.find((line) => line.level === 'error') ?? lines.at(-1);
  const rest = lines.filter((line) => line !== failure && line.level !== 'log' && line.level !== 'success').map((line) => line.text);
  toast('error', failure?.text ?? 'The action failed.', { detail: rest.join('\n') || undefined, log: log || undefined });
  return false;
}

export function dialog({ title, description, body, actions, wide = false, size = null, initialFocus, bind }) {
  return new Promise((resolve) => {
    const before = document.activeElement;
    const finish = (value) => {
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      if (before?.isConnected) before.focus?.({ preventScroll: true });
      resolve(value);
    };
    const onKey = (event) => {
      if (activePopover || !isOnTop(backdrop)) return;
      if (event.key === 'Tab') keepFocus(box, event);
      else if (event.key === 'Escape') {
        event.stopPropagation();
        finish(null);
      } else if (event.key === 'Enter' && !event.shiftKey && event.target.tagName !== 'TEXTAREA' && !event.target.closest?.('[data-enter="local"], .dialog-body button, .dialog-body summary')) {
        const primary = actions.find((action) => action.primary);
        if (primary && !primary.disabled?.()) {
          event.preventDefault();
          Promise.resolve(primary.value()).then((value) => value !== undefined && finish(value));
        }
      }
    };
    const buttons = actions.map((action) => {
      const node = button(action.label, {
        kind: action.kind ?? (action.primary ? 'primary' : ''),
        onClick: async () => {
          const value = await action.value?.();
          if (value !== undefined) finish(value);
        },
      });
      action.node = node;
      return node;
    });
    const refresh = () => {
      for (const action of actions) if (action.disabled) action.node.disabled = action.disabled();
    };
    const box = h(
      'div',
      { class: `dialog${wide ? ' wide' : ''}${size ? ` ${size}` : ''}`, role: 'dialog', 'aria-modal': 'true', onInput: refresh, onChange: refresh },
      h('div', { class: 'dialog-head' }, h('h2', {}, title), description ? h('p', {}, description) : null),
      body ? h('div', { class: 'dialog-body' }, body) : null,
      h('div', { class: 'dialog-foot' }, buttons),
    );
    const backdrop = h('div', { class: 'backdrop', onMousedown: (event) => event.target === backdrop && finish(null) }, box);
    overlay().append(backdrop);
    document.addEventListener('keydown', onKey, true);
    bind?.(finish);
    refresh();
    (initialFocus === null ? buttons.at(-1) : initialFocus ?? box.querySelector('input, select, textarea') ?? buttons.at(-1))?.focus();
  });
}

const isOnTop = (backdrop) => [...overlay().querySelectorAll('.backdrop')].at(-1) === backdrop;

function keepFocus(box, event) {
  const nodes = [...box.querySelectorAll('button, input, select, textarea, summary, a[href], [tabindex="0"]')].filter((node) => !node.disabled && node.checkVisibility());
  if (!nodes.length) return;
  const at = nodes.indexOf(document.activeElement);
  const edge = event.shiftKey ? at <= 0 : at === -1 || at === nodes.length - 1;
  if (!edge) return;
  event.preventDefault();
  nodes.at(event.shiftKey ? -1 : 0).focus();
}

export function drawer({ title, subtitle = null, status = null, actions = null, body, onClose = null }) {
  const before = document.activeElement;
  const close = () => {
    if (!backdrop.isConnected) return;
    document.removeEventListener('keydown', onKey, true);
    backdrop.remove();
    if (before?.isConnected) before.focus?.({ preventScroll: true });
    onClose?.();
  };
  const onKey = (event) => {
    if (activePopover || !isOnTop(backdrop)) return;
    if (event.key === 'Tab') keepFocus(box, event);
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    close();
  };
  const closeButton = h('button', { type: 'button', class: 'btn icon ghost', title: 'Close', 'aria-label': 'Close', onClick: close }, icon('close'));
  const box = h(
    'aside',
    { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('header', { class: 'drawer-head' }, h('div', { class: 'list-main' }, h('h2', {}, title, status), subtitle ? h('span', { class: 'ws-sub selectable' }, subtitle) : null), actions ? h('div', { class: 'page-actions' }, actions) : null, closeButton),
    h('div', { class: 'drawer-body' }, body),
  );
  const backdrop = h('div', { class: 'backdrop drawer-backdrop', onMousedown: (event) => event.target === backdrop && close() }, box);
  overlay().append(backdrop);
  document.addEventListener('keydown', onKey, true);
  closeButton.focus();
  return { node: box, close };
}

export function confirm({ title, description, confirmLabel = 'Confirm', danger = false }) {
  return dialog({
    title,
    description,
    actions: [
      { label: 'Cancel', value: () => null },
      { label: confirmLabel, primary: true, kind: danger ? 'danger filled' : 'primary', value: () => true },
    ],
  });
}

export function popover(anchor, build) {
  closePopover();
  const node = h('div', { class: 'popover', role: 'menu' });
  const close = () => closePopover();
  build(node, close);
  overlay().append(node);
  const rect = anchor.getBoundingClientRect();
  const left = Math.min(rect.left, window.innerWidth - node.offsetWidth - 12);
  node.style.left = `${Math.max(12, left)}px`;
  const below = window.innerHeight - rect.bottom - 18;
  const above = rect.top - 18;
  if (node.offsetHeight > below && above > below) {
    node.style.maxHeight = `${above}px`;
    node.style.top = `${Math.max(12, rect.top - 6 - Math.min(node.offsetHeight, above))}px`;
  } else {
    node.style.maxHeight = `${below}px`;
    node.style.top = `${rect.bottom + 6}px`;
  }
  const onDown = (event) => {
    if (!node.contains(event.target) && !anchor.contains(event.target)) close();
  };
  const onKey = (event) => {
    if (event.key === 'Escape') {
      const returns = node.contains(document.activeElement);
      close();
      if (returns) anchor.focus?.();
      return;
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    const items = [...node.querySelectorAll('.popover-item:not(:disabled)')];
    if (!items.length) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement);
    items[(at + step + items.length) % items.length]?.focus();
  };
  setTimeout(() => document.addEventListener('mousedown', onDown), 0);
  document.addEventListener('keydown', onKey);
  activePopover = { node, cleanup: () => {
    document.removeEventListener('mousedown', onDown);
    document.removeEventListener('keydown', onKey);
  } };
  (node.querySelector('input') ?? node.querySelector('.popover-item:not(:disabled)'))?.focus();
  return node;
}

export const pointAnchor = (event) => {
  const { clientX, clientY } = event;
  return { getBoundingClientRect: () => ({ left: clientX, right: clientX, top: clientY, bottom: clientY - 4 }), contains: () => false };
};

let activePopover = null;

export function closePopover() {
  if (!activePopover) return;
  activePopover.cleanup();
  activePopover.node.remove();
  activePopover = null;
}
