import { ActionRegistry } from './action.js';
import { AddAction } from './add.js';
import { CommitAction } from './commit.js';
import { PushAction } from './push.js';
import { RepoAction } from './repo/index.js';
import { StageAction, UnstageAction } from './staging.js';

export function createActionRegistry() {
  return new ActionRegistry().register(
    new AddAction(),
    new CommitAction(),
    new PushAction(),
    new StageAction(),
    new UnstageAction(),
    new RepoAction(),
  );
}
