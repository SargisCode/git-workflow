import { ConfigError } from '../utils/errors.js';
import { entriesToSettings, parseConfigList } from './format.js';

export class ConfigFile {
  static async read(git, file, kind) {
    const result = await git.run(['config', '--file', file, '--list', '-z']);
    if (result.code !== 0) {
      throw new ConfigError(`Could not read ${file}.`, {
        problems: [result.stderr.trim().replace(/^fatal: /, '') || `git config exited with ${result.code}`],
        hint: 'The file uses Git config syntax: [section], [area "name"], key = value.',
      });
    }
    return { file, ...entriesToSettings(parseConfigList(result.stdout), { file, kind }) };
  }

  static async readMatches(git, file) {
    const result = await git.run(['config', '--file', file, '-z', '--get-all', 'repository.match']);
    if (result.code === 1) return [];
    if (result.code !== 0) return null;
    return result.stdout.split('\0').filter(Boolean);
  }
}
