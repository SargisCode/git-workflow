import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { COMPOSE_FILES, DETECTORS } from './detectors.js';

const IGNORED = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', 'venv', '__pycache__', 'tmp']);
const MAX_FILE = 1024 * 1024;
const MAX_FOLDERS = 400;
const MAX_PACKAGES = 60;
const SCAN_DEPTH = 3;

const readable = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

const unique = (values) => [...new Set(values)];

export class ProjectDiscovery {
  #yaml;
  #detectors;
  #platform;

  constructor({ yaml, detectors = DETECTORS, platform = process.platform }) {
    this.#yaml = yaml;
    this.#detectors = detectors;
    this.#platform = platform;
  }

  inspectFolder(dir, { inheritedManager = null } = {}) {
    const files = readable(dir)
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    const read = (name) => {
      const file = path.join(dir, name);
      try {
        return statSync(file).size <= MAX_FILE ? readFileSync(file, 'utf8') : null;
      } catch {
        return null;
      }
    };
    const guarded = (parse) => (name) => {
      try {
        return parse(read(name) ?? '');
      } catch {
        return null;
      }
    };
    const context = { files, read, readJson: guarded(JSON.parse), readYaml: guarded((text) => this.#yaml.parse(text, { maxAliasCount: 100 })), platform: this.#platform, inheritedManager };
    const results = this.#detectors
      .map((detector) => {
        try {
          return detector.detect(context);
        } catch (error) {
          return { warnings: [`The ${detector.id} detector failed: ${error.message}`] };
        }
      })
      .filter(Boolean);
    const collect = (key) => results.flatMap((result) => result[key] ?? []);
    return {
      technologies: unique(collect('technologies')),
      sources: unique(collect('sources')),
      packageManagers: [...new Map(collect('packageManagers').map((entry) => [entry.name, entry])).values()],
      workspaces: unique(collect('workspaces')),
      scripts: collect('scripts'),
      suggestions: collect('suggestions'),
      warnings: collect('warnings'),
      name: results.find((result) => result.name)?.name ?? null,
      description: results.find((result) => result.description)?.description ?? null,
      environmentFiles: files.filter((name) => /^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name)).sort(),
    };
  }

  folders(root, depth = SCAN_DEPTH) {
    const found = [];
    let level = [''];
    for (let current = 1; current <= depth && found.length < MAX_FOLDERS; current += 1) {
      const next = [];
      for (const parent of level) {
        for (const entry of readable(path.join(root, parent))) {
          if (entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED.has(entry.name)) next.push(path.join(parent, entry.name));
        }
      }
      found.push(...next.slice(0, MAX_FOLDERS - found.length));
      level = next;
    }
    return found;
  }

  composeFiles(root, { scanSubfolders = true } = {}) {
    const result = [];
    for (const folder of ['', ...(scanSubfolders ? this.folders(root, 2) : [])]) {
      const names = new Set(readable(path.join(root, folder)).filter((entry) => entry.isFile()).map((entry) => entry.name));
      const file = COMPOSE_FILES.find((name) => names.has(name));
      if (file) result.push(path.join(folder, file));
    }
    return result;
  }

  discover(root, { scanSubfolders = true, suggestTasks = true } = {}) {
    const main = this.inspectFolder(root);
    const manager = main.packageManagers.find((entry) => ['npm', 'pnpm', 'yarn', 'bun'].includes(entry.name)) ?? null;
    const packages = scanSubfolders ? this.#packages(root, main, manager) : [];
    const suggestions = [main, ...packages].flatMap((folder) =>
      folder.suggestions.map((entry) => ({ ...entry, workingDirectory: folder.folder ?? '', name: folder.folder ? `${folder.folder}: ${entry.name}` : entry.name })),
    );
    const composeFiles = this.composeFiles(root, { scanSubfolders });
    return {
      name: path.basename(root),
      description: main.description ?? '',
      technologies: unique([...main.technologies, ...packages.flatMap((folder) => folder.technologies), ...(composeFiles.length ? ['Docker Compose'] : [])]),
      sources: main.sources,
      packageManagers: main.packageManagers,
      scripts: main.scripts,
      packages: packages.map(({ folder, technologies, scripts, environmentFiles }) => ({ folder, technologies, scripts, environmentFiles })),
      isWorkspace: main.workspaces.length > 0,
      environmentFiles: main.environmentFiles,
      composeFiles,
      suggestions: suggestTasks ? suggestions : suggestions.filter((entry) => entry.service),
      warnings: [main, ...packages].flatMap((folder) => folder.warnings),
    };
  }

  #packages(root, main, manager) {
    const matchers = main.workspaces.filter((pattern) => !pattern.startsWith('!')).map((pattern) => pattern.replace(/^\.\//, '').replace(/\/$/, ''));
    const declared = (folder) => matchers.some((pattern) => path.matchesGlob(folder.split(path.sep).join('/'), pattern));
    return this.folders(root, matchers.length ? SCAN_DEPTH : 1)
      .filter((folder) => !matchers.length || declared(folder) || !folder.includes(path.sep))
      .map((folder) => ({ folder: folder.split(path.sep).join('/'), ...this.inspectFolder(path.join(root, folder), { inheritedManager: matchers.length ? manager : null }) }))
      .filter((folder) => folder.sources.length)
      .slice(0, MAX_PACKAGES);
  }
}
