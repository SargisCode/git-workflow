import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_COMMIT_TYPES, IGNORED_DIRECTORIES, PACKAGE_FILES, RESERVED_AREA_NAMES } from './defaults.js';

const isDirectory = (file) => {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
};

const toAreaName = (value) =>
  value
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 50);

export class LayoutDetector {
  detect(root) {
    const areas = {};
    const add = (name, paths) => {
      let candidate = toAreaName(name);
      if (!candidate || RESERVED_AREA_NAMES.includes(candidate.toLowerCase())) candidate = `${candidate || 'area'}-dir`;
      let unique = candidate;
      for (let n = 2; areas[unique]; n += 1) unique = `${candidate}-${n}`;
      areas[unique] = { paths, scope: unique };
    };

    const workspaces = this.#expandWorkspaces(root, this.#readWorkspaces(root));
    for (const workspace of workspaces) add(path.posix.basename(workspace), [`${workspace}/`]);

    const workspaceParents = new Set(workspaces.map((workspace) => workspace.split('/')[0]));
    for (const entry of this.#entries(root).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED_DIRECTORIES.includes(entry.name)) continue;
      if (workspaceParents.has(entry.name)) continue;
      add(entry.name, [`${entry.name}/`]);
    }

    const packageFiles = PACKAGE_FILES.filter((name) => existsSync(path.join(root, name)));
    if (packageFiles.length > 0 && !areas.package) areas.package = { paths: packageFiles, scope: 'package' };

    return { areas, commit: { types: [...DEFAULT_COMMIT_TYPES] } };
  }

  #entries(root) {
    try {
      return readdirSync(root, { withFileTypes: true });
    } catch {
      return [];
    }
  }

  #readWorkspaces(root) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
      const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
      return Array.isArray(workspaces) ? workspaces : [];
    } catch {
      return [];
    }
  }

  #expandWorkspaces(root, patterns) {
    const directories = [];
    for (const pattern of patterns) {
      if (typeof pattern !== 'string' || pattern.startsWith('!')) continue;
      const clean = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
      if (clean.endsWith('/*') && !clean.slice(0, -2).includes('*')) {
        const parent = clean.slice(0, -2);
        const absolute = path.join(root, parent);
        if (!isDirectory(absolute)) continue;
        for (const entry of readdirSync(absolute, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_DIRECTORIES.includes(entry.name)) {
            directories.push(`${parent}/${entry.name}`);
          }
        }
      } else if (!clean.includes('*') && isDirectory(path.join(root, clean))) {
        directories.push(clean);
      }
    }
    return [...new Set(directories)].sort();
  }
}
