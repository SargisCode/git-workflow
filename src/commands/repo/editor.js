import { copyFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ConfigFile } from '../../config/config-file.js';
import { mergeSettings } from '../../config/format.js';
import { parseMatch } from '../../config/repositories.js';
import { validateConfig } from '../../config/schema.js';
import { UsageError, WorkflowError } from '../../utils/errors.js';

/** Settings that --set / --unset may change, by lower-cased key. */
const SETTINGS = Object.freeze({
  'commit.suggesttype': 'commit.suggestType',
  'commit.allowcustomtype': 'commit.allowCustomType',
  'commit.confirm': 'commit.confirm',
  'commit.maxheaderlength': 'commit.maxHeaderLength',
  'push.confirm': 'push.confirm',
  'state.ttlhours': 'state.ttlHours',
  'workflow.mode': 'workflow.mode',
  'staging.mode': 'staging.mode',
});

/** Split "name=value" (the first "=" separates). */
function splitPair(option, text) {
  const separator = text.indexOf('=');
  const name = separator === -1 ? '' : text.slice(0, separator).trim();
  const value = separator === -1 ? '' : text.slice(separator + 1).trim();
  if (!name || !value) {
    throw new UsageError(`--${option} expects NAME=VALUE (got ${JSON.stringify(text)}).`);
  }
  if (/[\n\r]/.test(name) || /[\n\r]/.test(value)) {
    throw new UsageError(`--${option}: line breaks are not allowed (${JSON.stringify(text)}).`);
  }
  return { name, value };
}

function settingKey(option, key) {
  const canonical = SETTINGS[key.trim().toLowerCase()];
  if (!canonical) {
    throw new UsageError(`--${option}: "${key}" cannot be changed here.`, {
      hint: `Allowed: ${Object.values(SETTINGS).join(', ')}${option === 'unset' ? ', commit.type' : ''}. Areas use --area/--scope/--description/--remove-area; commit types use --type.`,
    });
  }
  return canonical;
}

/**
 * The changes that "repo register" / "repo update" options ask for.
 */
export class RegistrationEdits {
  /**
   * @param {object} edits
   * @param {Map<string, string[]>} edits.areas
   * @param {{ area: string, field: string, value: string }[]} edits.fields
   * @param {{ key: string, value: string }[]} edits.set
   * @param {string[]} edits.unset
   * @param {string[]} edits.types
   * @param {string[]} edits.removeAreas
   */
  constructor({ areas, fields, set, unset, types, removeAreas }) {
    this.areas = areas;
    this.fields = fields;
    this.set = set;
    this.unset = unset;
    this.types = types;
    this.removeAreas = removeAreas;
  }

  /**
   * Turn the command-line options into edits.
   * @param {import('./index.js').RepoOptions} [options]
   */
  static fromOptions(options = {}) {
    const areas = new Map();
    for (const text of options.areas ?? []) {
      const { name, value } = splitPair('area', text);
      const paths = value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      if (paths.length === 0) throw new UsageError(`--area ${name}: at least one path is required.`);
      areas.set(name, [...(areas.get(name) ?? []), ...paths]);
    }
    const fields = [];
    for (const [option, field] of [
      ['scopes', 'scope'],
      ['descriptions', 'description'],
    ]) {
      for (const text of options[option] ?? []) {
        const { name, value } = splitPair(field, text);
        fields.push({ area: name, field, value });
      }
    }
    const set = (options.set ?? []).map((text) => {
      const { name, value } = splitPair('set', text);
      return { key: settingKey('set', name), value };
    });
    const unset = (options.unset ?? []).map((key) =>
      key.trim().toLowerCase() === 'commit.type' ? 'commit.type' : settingKey('unset', key),
    );
    const types = (options.types ?? []).map((type) => type.trim()).filter(Boolean);
    const removeAreas = [...new Set(options.removeAreas ?? [])];
    for (const name of removeAreas) {
      if (areas.has(name)) throw new UsageError(`Area "${name}" is both added (--area) and removed (--remove-area).`);
    }
    return new RegistrationEdits({ areas, fields, set, unset, types, removeAreas });
  }

  get isEmpty() {
    return (
      this.areas.size + this.fields.length + this.set.length + this.unset.length + this.types.length + this.removeAreas.length === 0
    );
  }
}

/**
 * Changes a registration file with "git config --file" on a temporary copy, and checks the
 * result exactly as the workflow will load it before anything replaces the real file.
 */
export class RegistrationEditor {
  #services;
  #git;

  /**
   * @param {import('../../config/services.js').WorkflowServices} services
   * @param {import('../../git/git-client.js').GitClient} git
   */
  constructor(services, git) {
    this.#services = services;
    this.#git = git;
  }

  /**
   * Read a repository file and check it exactly as the workflow will load it.
   * @param {string} file
   * @param {object | null} global the global configuration (ConfigLoader.loadGlobal)
   * @returns {Promise<{ parsed: object, config: object }>}
   */
  async validate(file, global) {
    const parsed = await ConfigFile.read(this.#git, file, 'repository');
    const problems = [];
    for (const line of parsed.matches) {
      const match = parseMatch(line, this.#services.env);
      if (match.error) problems.push(`repository.match ${match.error}`);
    }
    if (problems.length) {
      throw new WorkflowError(`Invalid match line(s): ${problems.join('; ')}`);
    }
    const config = validateConfig(mergeSettings(global?.settings ?? {}, parsed.settings), {
      source: 'repository configuration',
    });
    return { parsed, config };
  }

  /**
   * Copy `source` (or write `text`) to a hidden temporary file next to the target, apply the
   * edits, validate, and return the temporary file. The caller renames it into place.
   * @param {{ target: string, text?: string, source?: string, edits: RegistrationEdits, existingAreas: string[] }} request
   */
  async prepare({ target, text, source, edits, existingAreas }) {
    const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
    try {
      if (source) copyFileSync(source, temp);
      else writeFileSync(temp, text, { mode: 0o600 });
      await this.#apply(temp, edits, existingAreas);
      const global = await this.#services.loader.loadGlobal(this.#git);
      const result = await this.validate(temp, global);
      return { temp, ...result, global };
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }

  async #config(file, args, { allowMissing = false } = {}) {
    const result = await this.#git.run(['config', '--file', file, ...args]);
    // 5: "--unset" of a key that is not set.
    if (result.code === 0 || (allowMissing && result.code === 5)) return result;
    throw new WorkflowError(
      `Could not update the configuration (git config ${args.join(' ')}): ${result.stderr.trim() || `exit code ${result.code}`}`,
    );
  }

  /**
   * Apply the edits to `file` (a temporary copy). Area sections that do not exist yet are
   * created; an existing area keeps its scope unless --scope changes it.
   */
  async #apply(file, edits, existingAreas) {
    const known = new Set(existingAreas);
    for (const name of edits.removeAreas) {
      if (!known.has(name)) {
        throw new UsageError(`There is no area "${name}" to remove.`, {
          hint: known.size ? `Configured areas: ${[...known].join(', ')}` : 'This registration has no areas.',
        });
      }
      await this.#config(file, ['--remove-section', `area.${name}`]);
      known.delete(name);
    }
    for (const [name, paths] of edits.areas) {
      const isNew = !known.has(name);
      await this.#config(file, ['--unset-all', `area.${name}.path`], { allowMissing: true });
      for (const entry of paths) await this.#config(file, ['--add', `area.${name}.path`, entry]);
      if (isNew && !edits.fields.some((edit) => edit.area === name && edit.field === 'scope')) {
        await this.#config(file, [`area.${name}.scope`, name]);
      }
      known.add(name);
    }
    for (const { area, field, value } of edits.fields) {
      if (!known.has(area)) {
        throw new UsageError(`There is no area "${area}" to set a ${field} for.`, {
          hint: `Create it with --area ${area}=<path>[,<path>...]`,
        });
      }
      await this.#config(file, [`area.${area}.${field}`, value]);
    }
    if (edits.types.length > 0) {
      await this.#config(file, ['--unset-all', 'commit.type'], { allowMissing: true });
      for (const type of edits.types) await this.#config(file, ['--add', 'commit.type', type]);
    }
    for (const key of edits.unset) {
      await this.#config(file, ['--unset-all', key], { allowMissing: true });
    }
    for (const { key, value } of edits.set) await this.#config(file, [key, value]);
  }
}
