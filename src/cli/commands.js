import { AddCommand } from '../commands/add.js';
import { CommitCommand } from '../commands/commit.js';
import { ConfigCommand } from '../commands/config.js';
import { DoctorCommand } from '../commands/doctor.js';
import { InitCommand } from '../commands/init.js';
import { PushCommand } from '../commands/push.js';
import { RepoCommand } from '../commands/repo/index.js';
import { StageCommand, StagedCommand, UnstageCommand } from '../commands/staging.js';
import { StatusCommand } from '../commands/status.js';
import { CommandRegistry } from './command.js';

/** Every git-workflow command. Adding a command means adding it here. */
export function createCommandRegistry() {
  return new CommandRegistry().register(
    new AddCommand(),
    new CommitCommand(),
    new PushCommand(),
    new StatusCommand(),
    new ConfigCommand(),
    new StageCommand(),
    new UnstageCommand(),
    new StagedCommand(),
    new InitCommand(),
    new RepoCommand(),
    new DoctorCommand(),
  );
}
