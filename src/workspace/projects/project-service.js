import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { json } from '../core/database.js';
import { projectError } from '../core/errors.js';
import { newId } from '../core/ids.js';

const ICON_LIMIT = 64 * 1024;

export function inspectDirectory(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw projectError('invalid-path', 'Choose a folder with an absolute path.');
  let info;
  try {
    info = statSync(dir);
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') throw projectError('permission-denied', `You don’t have permission to open ${dir}.`, { recovery: ['Change the folder’s permissions, then try again.'] });
    throw projectError('directory-missing', `The folder does not exist: ${dir}`, { recovery: ['Choose the folder’s new location.'] });
  }
  if (!info.isDirectory()) throw projectError('not-a-directory', `${dir} is a file, not a folder.`);
  try {
    accessSync(dir, constants.R_OK | constants.X_OK);
    readdirSync(dir);
  } catch {
    throw projectError('permission-denied', `You don’t have permission to read ${dir}.`, { recovery: ['Change the folder’s permissions, then try again.'] });
  }
  return realpathSync.native(dir);
}

export class ProjectService {
  #db;
  #events;
  #discovery;
  #settings;

  constructor({ db, events, discovery, settings }) {
    this.#db = db;
    this.#events = events;
    this.#discovery = discovery;
    this.#settings = settings;
  }

  discoverProject(dir) {
    const location = inspectDirectory(dir);
    const duplicate = this.findByPath(location);
    const { scanSubfolders, suggestTasks } = this.#settings.get('projects');
    return { path: location, duplicateOf: duplicate ? { id: duplicate.id, name: duplicate.name } : null, isGitRepository: existsSync(path.join(location, '.git')), ...this.#discovery.discover(location, { scanSubfolders, suggestTasks }) };
  }

  detectTechnologies(id) {
    const project = this.getProject(id);
    const discovered = this.discoverProject(project.path);
    this.#db.update('projects', id, { metadata: JSON.stringify(this.#metadata(discovered)), updated_at: Date.now() });
    this.#publish('project.updated', this.getProject(id));
    return discovered;
  }

  registerProject({ path: dir, name = null, description = null, icon = null, tags = [], isFavorite = false }) {
    const discovered = this.discoverProject(dir);
    if (discovered.duplicateOf) throw projectError('duplicate-registration', `This folder is already registered as “${discovered.duplicateOf.name}”.`, { component: discovered.duplicateOf.name, data: { projectId: discovered.duplicateOf.id } });
    const now = Date.now();
    const id = newId();
    this.#db.transaction(() => {
      this.#db.insert('projects', {
        id,
        name: name?.trim() || discovered.name,
        path: discovered.path,
        description: description ?? discovered.description,
        icon: this.#icon(icon),
        metadata: JSON.stringify(this.#metadata(discovered)),
        created_at: now,
        updated_at: now,
        last_accessed_at: now,
        is_favorite: Number(isFavorite),
        availability_status: 'available',
      });
      this.#saveTags(id, tags);
    });
    const project = this.getProject(id);
    this.#publish('project.registered', project, `Registered ${project.name}`);
    return project;
  }

  updateProject(id, changes) {
    this.getProject(id);
    const row = { updated_at: Date.now() };
    if (changes.name !== undefined) row.name = changes.name.trim();
    if (changes.description !== undefined) row.description = changes.description;
    if (changes.icon !== undefined) row.icon = this.#icon(changes.icon);
    if (changes.isFavorite !== undefined) row.is_favorite = Number(changes.isFavorite);
    this.#db.transaction(() => {
      this.#db.update('projects', id, row);
      if (changes.tags) this.#saveTags(id, changes.tags);
    });
    const project = this.getProject(id);
    this.#publish('project.updated', project);
    return project;
  }

  relocateProject(id, dir) {
    const project = this.getProject(id);
    const location = inspectDirectory(dir);
    const other = this.findByPath(location);
    if (other && other.id !== id) throw projectError('duplicate-registration', `This folder is already registered as “${other.name}”.`, { component: other.name });
    const discovered = this.#discovery.discover(location, this.#settings.get('projects'));
    this.#db.update('projects', id, { path: location, availability_status: 'available', metadata: JSON.stringify(this.#metadata({ ...discovered, path: location })), updated_at: Date.now() });
    const updated = this.getProject(id);
    this.#publish('project.updated', updated, `Moved ${project.name} to ${location}`);
    return updated;
  }

  removeProject(id) {
    const project = this.getProject(id);
    this.#db.run('DELETE FROM projects WHERE id = ?', [id]);
    this.#publish('project.removed', project, `Removed ${project.name} from Prism. Its files were not touched.`);
    return { removed: true, path: project.path };
  }

  touch(id) {
    this.#db.run('UPDATE projects SET last_accessed_at = ? WHERE id = ?', [Date.now(), id]);
  }

  revalidateProject(id) {
    const project = this.getProject(id);
    let status = 'available';
    try {
      inspectDirectory(project.path);
    } catch (error) {
      status = error.code === 'permission-denied' ? 'denied' : 'missing';
    }
    if (status !== project.availabilityStatus) {
      this.#db.run('UPDATE projects SET availability_status = ? WHERE id = ?', [status, id]);
      this.#publish('project.updated', this.getProject(id), status === 'available' ? `${project.name} is available again` : `The folder of ${project.name} is not available`);
    }
    return this.getProject(id);
  }

  revalidateAll() {
    return this.listProjects().map((project) => this.revalidateProject(project.id));
  }

  getProject(id) {
    const row = this.#db.get('SELECT * FROM projects WHERE id = ?', [id]);
    if (!row) throw projectError('project-not-found', 'That project is no longer registered.');
    return this.#toProject(row);
  }

  findByPath(location) {
    const direct = this.#db.get('SELECT * FROM projects WHERE path = ?', [location]);
    if (direct) return this.#toProject(direct);
    let target;
    try {
      target = statSync(location);
    } catch {
      return null;
    }
    return (
      this.listProjects().find((project) => {
        try {
          const info = statSync(project.path);
          return info.ino !== 0 && info.ino === target.ino && info.dev === target.dev;
        } catch {
          return false;
        }
      }) ?? null
    );
  }

  listProjects() {
    return this.#db.all('SELECT * FROM projects ORDER BY name COLLATE NOCASE').map((row) => this.#toProject(row));
  }

  #metadata(discovered) {
    return {
      technologies: discovered.technologies,
      packageManagers: discovered.packageManagers,
      environmentFiles: discovered.environmentFiles,
      composeFiles: discovered.composeFiles,
      isWorkspace: discovered.isWorkspace,
      packages: discovered.packages.map((entry) => entry.folder),
      isGitRepository: existsSync(path.join(discovered.path, '.git')),
      detectedAt: Date.now(),
    };
  }

  #icon(icon) {
    if (icon === null || icon === '') return null;
    if (icon.length <= 8) return icon;
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(icon) || icon.length > ICON_LIMIT) throw projectError('unsupported-icon', 'Use an emoji, one or two letters, or a small PNG, JPEG or WebP image.');
    return icon;
  }

  #saveTags(id, tags) {
    this.#db.run('DELETE FROM project_tags WHERE project_id = ?', [id]);
    for (const tag of new Set(tags.map((entry) => entry.trim()).filter(Boolean))) this.#db.insert('project_tags', { project_id: id, tag });
  }

  #toProject(row) {
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      description: row.description,
      icon: row.icon,
      metadata: json(row.metadata, {}),
      tags: this.#db.all('SELECT tag FROM project_tags WHERE project_id = ? ORDER BY tag COLLATE NOCASE', [row.id]).map((entry) => entry.tag),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: row.last_accessed_at,
      isFavorite: Boolean(row.is_favorite),
      availabilityStatus: row.availability_status,
    };
  }

  #publish(type, project, message = null) {
    this.#events.publish(type, { source: { kind: 'project', id: project.id, name: project.name }, payload: { projectId: project.id }, message });
  }
}
