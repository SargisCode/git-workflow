import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { projectError, validationError } from '../core/errors.js';
import { findExecutable } from '../core/executables.js';

const KNOWN = [
  { id: 'vscode', name: 'Visual Studio Code', command: 'code', app: 'Visual Studio Code' },
  { id: 'cursor', name: 'Cursor', command: 'cursor', app: 'Cursor' },
  { id: 'webstorm', name: 'WebStorm', command: 'webstorm', app: 'WebStorm' },
  { id: 'intellij', name: 'IntelliJ IDEA', command: 'idea', app: 'IntelliJ IDEA' },
  { id: 'zed', name: 'Zed', command: 'zed', app: 'Zed' },
  { id: 'sublime', name: 'Sublime Text', command: 'subl', app: 'Sublime Text' },
];

export class EditorService {
  #settings;
  #env;
  #platform;

  constructor({ settings, env, platform = process.platform }) {
    this.#settings = settings;
    this.#env = env;
    this.#platform = platform;
  }

  list() {
    const custom = this.#settings.get('projects').editors;
    const taken = new Set(custom.map((entry) => entry.id));
    const detected = KNOWN.filter((entry) => !taken.has(entry.id)).flatMap((entry) => {
      const { path: file } = findExecutable(entry.command, { env: this.#env, platform: this.#platform });
      if (file) return [{ id: entry.id, name: entry.name, executable: file, arguments: ['{path}'], detected: true }];
      const bundle = [`/Applications/${entry.app}.app`, path.join(this.#env.HOME ?? '/', 'Applications', `${entry.app}.app`)].find((dir) => this.#platform === 'darwin' && existsSync(dir));
      return bundle ? [{ id: entry.id, name: entry.name, executable: '/usr/bin/open', arguments: ['-a', bundle, '{path}'], detected: true }] : [];
    });
    return [...custom.map((entry) => ({ ...entry, detected: false })), ...detected];
  }

  open(project, editorId = null) {
    const editors = this.list();
    const wanted = editorId ?? this.#settings.get('projects').defaultEditor;
    const editor = wanted ? editors.find((entry) => entry.id === wanted) : editors[0];
    if (!editor) throw projectError('editor-not-found', 'No editor is configured.', { recovery: ['Add one in Settings → Projects.'] });
    if (!editor.arguments.some((argument) => argument.includes('{path}'))) throw validationError(`The arguments of ${editor.name} need “{path}”.`);
    const { path: file } = findExecutable(editor.executable, { cwd: project.path, env: this.#env, platform: this.#platform });
    if (!file) throw projectError('editor-not-found', `${editor.name} was not found at ${editor.executable}.`, { recovery: ['Correct its path in Settings → Projects.'] });
    return new Promise((resolve, reject) => {
      const child = spawn(file, editor.arguments.map((argument) => argument.replaceAll('{path}', project.path)), { cwd: project.path, env: this.#env, detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', (error) => reject(projectError('editor-failed', `${editor.name} could not be started.`, { diagnostics: error.message })));
      child.once('spawn', () => {
        child.unref();
        resolve({ editor: editor.name });
      });
    });
  }
}
