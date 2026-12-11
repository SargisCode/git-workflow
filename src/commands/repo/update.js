import { readFileSync, renameSync, rmSync } from 'node:fs';
import { ConfigFile } from '../../config/config-file.js';
import { ExitCode, UsageError } from '../../utils/errors.js';
import { warnAboutAreaPaths } from './area-paths.js';
import { RegistrationEdits, RegistrationEditor } from './editor.js';
import { nameOf, RepoSubcommand } from './subcommand.js';

/** git-workflow repo update [<target>] --area/--scope/...: change a registration. */
export class UpdateSubcommand extends RepoSubcommand {
  static id = 'update';

  async run(target, options) {
    const { cwd } = this.context;
    const { logger } = this;
    const edits = RegistrationEdits.fromOptions(options);
    if (edits.isEmpty) {
      throw new UsageError('Nothing to update.', {
        hint: 'Use --area NAME=PATH[,PATH], --scope NAME=SCOPE, --description NAME=TEXT, --remove-area NAME, --type TYPE, --set KEY=VALUE or --unset KEY.',
      });
    }
    const located = await this.registrations.locate(target, cwd);
    const git = located.repo?.git ?? this.services.homeGit();
    const current = await ConfigFile.read(git, located.file, 'repository');
    const before = readFileSync(located.file, 'utf8');
    const prepared = await new RegistrationEditor(this.services, git).prepare({
      target: located.file,
      source: located.file,
      edits,
      existingAreas: Object.keys(current.settings.areas ?? {}),
    });
    const after = readFileSync(prepared.temp, 'utf8');
    if (after === before) {
      rmSync(prepared.temp, { force: true });
      logger.info(`No changes: ${this.display(located.file)} already has these settings.`);
      return ExitCode.OK;
    }
    renameSync(prepared.temp, located.file);
    logger.success(`Updated ${this.display(located.file)}`);
    const areas = prepared.config.areas;
    if (prepared.parsed.hasAreas) {
      const width = Math.max(4, ...areas.map((area) => area.name.length));
      for (const area of areas) {
        logger.log(`  ${area.name.padEnd(width)}  scope: ${area.scope.padEnd(width)}  paths: ${area.paths.join(', ')}`);
      }
    } else {
      logger.log('  (no areas configured; they are detected from the layout)');
    }
    await warnAboutAreaPaths(located.repo, prepared.parsed.hasAreas ? areas : [], logger);
    logger.hint(`The repository itself was not changed. Full view: git-workflow repo show ${nameOf(located.file)}`);
    return ExitCode.OK;
  }
}
