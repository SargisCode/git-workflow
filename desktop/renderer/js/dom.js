import { iconMarkup } from './icons.js';

export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'selected') node[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function icon(name, className) {
  const node = document.createElement('span');
  node.dataset.icon = name;
  if (className) node.className = className;
  node.innerHTML = iconMarkup(name);
  return node;
}

export function replace(node, ...children) {
  node.replaceChildren();
  append(node, children);
  return node;
}

export function button(label, { kind = '', iconName, onClick, title, disabled, small } = {}) {
  return h(
    'button',
    { type: 'button', class: ['btn', kind, small ? 'small' : ''].filter(Boolean).join(' '), title, disabled, onClick },
    iconName ? icon(iconName) : null,
    label,
  );
}

export function splitPath(file) {
  const index = file.lastIndexOf('/');
  return index === -1 ? { dir: '', base: file } : { dir: file.slice(0, index), base: file.slice(index + 1) };
}

export function fileLabel(file) {
  const { dir, base } = splitPath(file);
  return h('span', { class: 'file-name', title: file }, h('span', { class: 'base' }, base), dir ? h('span', { class: 'dir' }, dir) : null);
}
