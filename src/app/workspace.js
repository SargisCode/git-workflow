import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WorkflowRunner } from '../actions/runner.js';
import { componentGroups } from '../actions/commit.js';
import { mainDirectory } from '../config/repositories.js';
import { GitOperations } from '../git/operations.js';
import { fingerprintOf, inspectPatch } from '../git/partial.js';
import { describeChange, isStaged } from '../git/status.js';
import { StagingStore } from '../staging/isolated.js';
import { UsageError, WorkflowError } from '../utils/errors.js';
import { parseCloneSource } from './clone.js';
import { AutomationStore, fillTemplate } from './automation.js';
import { AutomationRunner } from './automation-runner.js';
import { SHELL_WARNING } from '../engine/command-runner.js';
import { createMemoryLogger } from '../utils/logger.js';
import { analyzeStaged, analyzeWorkingTree, isNestedRepository } from '../workflow/area-detector.js';
import { suggestCommitType } from '../workflow/commit-suggester.js';
import { listUnpushedCommits, groupsOf, planPush, pushChoices } from '../workflow/push-plan.js';
import { resolveScope } from '../workflow/scope-resolver.js';
import { compareVersions, parseCommit, parseVersion, prependChangelog, renderNotes, suggestBump } from '../workflow/release-plan.js';
import { detectHosting } from './hosting.js';

const DIFF_LIMIT = 512 * 1024;

const STAGED_LABELS = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed' };

const hasWorktreeChange = (entry) =>
  entry.kind === 'untracked' || ((entry.kind === 'changed' || entry.kind === 'renamed' || entry.kind === 'unmerged') && entry.y !== '.');

function truncate(text) {
  if (text.length <= DIFF_LIMIT) return { text, truncated: false };
  return { text: text.slice(0, DIFF_LIMIT), truncated: true };
}

function requirePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.some((entry) => typeof entry !== 'string' || entry === '')) {
    throw new UsageError('Pass at least one file path.');
  }
  if (paths.some((entry) => entry.includes('\0') || path.isAbsolute(entry))) {
    throw new UsageError('File paths must be relative to the repository root.');
  }
  return paths;
}

const done = (text, extra = {}) => ({ ok: true, code: 0, lines: [{ level: 'success', text }], ...extra });

const optionalText = (value, name) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new UsageError(`"${name}" must be text.`);
  return value;
};

export class AppWorkspace {
  #repo;
  #services;
  #env;
  #operations;
  #trash;
  #automation;

  constructor({ repo, services, env, trash = null }) {
    this.#repo = repo;
    this.#trash = trash;
    this.#services = services;
    this.#env = env;
    this.#operations = new GitOperations(repo, { trash });
  }

  get repo() {
    return this.#repo;
  }

  async state() {
    const repo = this.#repo;
    const loaded = await this.#services.loader.load(repo);
    const { config } = loaded;
    const branch = await repo.currentBranch();
    const upstream = branch ? await repo.remotes.upstream() : null;
    const counts = upstream ? await repo.remotes.aheadBehind() : null;
    const isolated = config.staging?.mode === 'isolated';
    const tree = await analyzeWorkingTree(repo, config.areas);

    return {
      repository: {
        name: path.basename(repo.root),
        root: repo.root,
        mainDirectory: mainDirectory(repo),
        branch,
        head: await repo.headCommit(),
        upstream,
        ahead: counts?.ahead ?? null,
        behind: counts?.behind ?? null,
        operation: repo.operationInProgress() ?? null,
        bisecting: repo.bisect.active(),
        lastFetched: repo.sync.lastFetched(),
        mode: loaded.mode,
        registered: Boolean(loaded.configured),
        configFile: loaded.file ? this.#services.home.display(loaded.file) : null,
        configSource: loaded.source,
        stagingMode: isolated ? 'isolated' : 'shared',
        warnings: config.warnings ?? [],
      },
      areas: config.areas.map((area) => ({ name: area.name, scope: area.scope, paths: area.paths })),
      files: tree.files.filter((entry) => entry.kind !== 'ignored').map((entry) => this.#file(entry)),
      staging: isolated ? await this.#isolatedStaging(config, branch) : await this.#sharedStaging(config, branch),
      commit: {
        types: config.commit.types,
        allowCustomType: config.commit.allowCustomType,
        maxHeaderLength: config.commit.maxHeaderLength,
      },
      push: await this.#pushPreview(config, branch, upstream),
    };
  }

  async diff({ path: file, kind, area, ignoreWhitespace = false }) {
    const space = ignoreWhitespace === true ? ['-w'] : [];
    const repo = this.#repo;
    if (kind === 'area') {
      if (typeof area !== 'string' || !area) throw new UsageError('Pass the component of the staging area.');
      const store = new StagingStore(repo);
      return truncate(await store.diff(area, await store.head()));
    }
    const [checked] = requirePaths([file]);
    if (kind !== 'staged') {
      const [entry] = await repo.index.status([`:(top,literal)${checked}`]);
      if (entry?.kind === 'untracked' && entry.path.text === checked && !isNestedRepository(entry)) {
        const result = await repo.git.run(['diff', '--no-index', '--', '/dev/null', checked]);
        return { ...truncate(result.stdout), partial: { allowed: false, reason: 'This file is new. Stage it as a whole.' } };
      }
    }
    const side = kind === 'staged' ? 'staged' : 'worktree';
    const { buffer, text } = await repo.partial.read({ path: checked, kind: side, ignoreWhitespace: space.length > 0 });
    const shown = truncate(text);
    return { ...shown, partial: await this.#partialState(text, shown.truncated, space.length > 0), fingerprint: space.length ? null : fingerprintOf(buffer) };
  }

  async #partialState(text, truncated, ignoringWhitespace) {
    if (!text.trim()) return { allowed: false, reason: null };
    if (this.#isolated(await this.#services.loader.load(this.#repo))) return { allowed: false, reason: 'Staging parts of a file is not available with isolated staging.' };
    if (ignoringWhitespace) return { allowed: false, reason: 'Turn off Ignore whitespace to pick hunks and lines.' };
    if (truncated) return { allowed: false, reason: 'This diff is too large to pick lines from.' };
    return inspectPatch(text);
  }

  async rewritePlan({ base } = {}) {
    return this.#repo.rewrite.plan({ base });
  }

  async rewriteHistory({ base, head, steps, backup = true } = {}) {
    const result = await this.#repo.rewrite.apply({ base, head, steps, backup: backup !== false });
    if (!result.changed) return done('Nothing changed: the new history is the same as before.', { rewrite: result });
    const kept = result.backup ? ` The previous history is kept on ${result.backup}.` : '';
    return done(`Rewrote ${result.branch}: it now has ${result.commits === 1 ? '1 commit' : `${result.commits} commits`} after the starting point.${kept}`, { rewrite: result });
  }

  async bisectStatus() {
    return this.#repo.bisect.status();
  }

  async bisectStart({ bad, good } = {}) {
    const status = await this.#repo.bisect.start({ bad, good });
    return done(`Started the bisect. Checked out ${status.current?.short ?? 'a commit'} to test.`, { status });
  }

  async bisectMark({ verdict, commit } = {}) {
    const status = await this.#repo.bisect.mark({ verdict, commit });
    const text = status.culprit ? `Found it: ${status.culprit.short} is the first bad commit.` : status.suspects?.length ? 'Only skipped commits are left, so the first bad commit cannot be narrowed down further.' : `Marked as ${verdict}. Checked out ${status.current?.short ?? 'the next commit'} to test.`;
    return done(text, { status });
  }

  async bisectReset() {
    await this.#repo.bisect.reset();
    return done('Ended the bisect and went back to where you started.');
  }

  async stageLines(request = {}) {
    return this.#partialApply('stage', request);
  }

  async unstageLines(request = {}) {
    return this.#partialApply('unstage', request);
  }

  async discardLines(request = {}) {
    await this.#repo.snapshots.createQuietly('discardLines');
    return this.#partialApply('discard', request);
  }

  async #partialApply(action, { path: file, selection, fingerprint } = {}) {
    const [checked] = requirePaths([file]);
    if (this.#isolated(await this.#services.loader.load(this.#repo))) {
      throw new WorkflowError('Staging parts of a file is not available with isolated staging.', { hint: 'Stage the whole file for its component instead.' });
    }
    const { lines } = await this.#repo.partial.apply({ path: checked, kind: action === 'unstage' ? 'staged' : 'worktree', action, selection, fingerprint });
    const amount = lines === 1 ? '1 line' : `${lines} lines`;
    const verb = { stage: 'Staged', unstage: 'Unstaged', discard: 'Discarded' }[action];
    return done(`${verb} ${amount} in ${checked}.`, { count: lines });
  }

  async stage({ paths, to }) {
    const files = requirePaths(paths);
    if (this.#isolated(await this.#services.loader.load(this.#repo))) {
      return this.#run('stage', { paths: files, ...(to ? { to } : {}) });
    }
    return this.#run('add', { yes: true, includePartial: true, paths: files });
  }

  async unstage({ paths, area }) {
    const loaded = await this.#services.loader.load(this.#repo);
    if (this.#isolated(loaded)) {
      if (typeof area !== 'string' || !area) throw new UsageError('Pass the component to unstage from.');
      return this.#run('unstage', { areas: [area], paths: paths?.length ? requirePaths(paths) : [] });
    }
    const files = requirePaths(paths);
    const repo = this.#repo;
    const args = (await repo.headCommit())
      ? ['--literal-pathspecs', 'reset', '-q', '--', ...files]
      : ['--literal-pathspecs', 'rm', '--cached', '-q', '-r', '--', ...files];
    const result = await repo.git.run(args);
    const lines = result.code === 0
      ? [{ level: 'success', text: `Unstaged ${files.length} file(s); the working tree was not changed.` }]
      : [{ level: 'error', text: result.stderr.trim() || `git exited with code ${result.code}` }];
    return { ok: result.code === 0, code: result.code, lines };
  }

  async commit(request) {
    const type = optionalText(request.type, 'type');
    const message = optionalText(request.description, 'description');
    if (!type) throw new UsageError('Choose a commit type.');
    if (!message) throw new UsageError('Write a commit description.');
    const options = { yes: true, type, message };
    if (request.noScope) options.noScope = true;
    else if (optionalText(request.scope, 'scope') !== undefined) options.scope = request.scope;
    const area = optionalText(request.area, 'area');
    if (area) options.areas = [area];
    else if (request.paths !== undefined) options.paths = requirePaths(request.paths);
    for (const key of ['body', 'footer', 'breakingDescription']) {
      const value = optionalText(request[key], key);
      if (value !== undefined) options[key] = value;
    }
    if (request.breaking) options.breaking = true;
    return this.#run('commit', options);
  }

  async configList() {
    return this.#repo.configEditor.list();
  }

  async configAdd({ scope, key, value } = {}) {
    await this.#repo.configEditor.add({ scope, key, value });
    return done(`Added ${key} to the ${scope} settings.`);
  }

  async configSet({ scope, key, value, previous = null } = {}) {
    await this.#repo.configEditor.set({ scope, key, value, previous });
    return done(`Saved ${key} in the ${scope} settings.`);
  }

  async configUnset({ scope, key, value = null } = {}) {
    await this.#repo.configEditor.unset({ scope, key, value });
    return done(`Removed ${key} from the ${scope} settings.`);
  }

  async repoFileRead({ kind } = {}) {
    return this.#repo.repoFiles.read(kind);
  }

  async repoFileWrite({ kind, text, hash } = {}) {
    const file = this.#repo.repoFiles.write(kind, { text, hash });
    return done(`Saved ${kind === 'gitignore' ? '.gitignore' : '.gitattributes'}.`, { file });
  }

  async ignorePreview({ text } = {}) {
    return this.#repo.repoFiles.previewIgnore(text);
  }

  async checkPath({ path: file } = {}) {
    return this.#repo.repoFiles.checkPath(file);
  }

  async hooksList() {
    return this.#repo.hooks.list();
  }

  async hookRead({ name } = {}) {
    return this.#repo.hooks.read({ name });
  }

  async hookWrite({ name, text, hash = null } = {}) {
    const hook = await this.#repo.hooks.write({ name, text, hash });
    return done(`Saved the ${name} hook.`, { hook });
  }

  async hookSetEnabled({ name, enabled } = {}) {
    await this.#repo.hooks.setEnabled({ name, enabled: enabled === true });
    return done(enabled === true ? `Turned on the ${name} hook.` : `Turned off the ${name} hook. Its contents are kept.`);
  }

  async hookSetExecutable({ name, executable } = {}) {
    await this.#repo.hooks.setExecutable({ name, executable: executable === true });
    return done(executable === true ? `${name} is now executable.` : `${name} is no longer executable.`);
  }

  async submodules() {
    return this.#repo.submodules.list();
  }

  async submoduleAdd({ url, path: target, branch = null } = {}) {
    const added = await this.#repo.submodules.add({ url, path: target, branch: optionalText(branch, 'branch') ?? null });
    return done(`Added the submodule ${added.path}. Commit .gitmodules and ${added.path} to record it.`);
  }

  async submoduleInit({ paths = [], recursive = false } = {}) {
    await this.#repo.submodules.init({ paths, recursive: recursive === true });
    return done(recursive === true ? 'Initialized and checked out the submodules, including nested ones.' : 'Initialized the submodules. Update them to check out their files.');
  }

  async submoduleUpdate({ paths = [], recursive = false } = {}) {
    await this.#repo.submodules.update({ paths, recursive: recursive === true, init: true });
    return done('Checked out the commits the repository records for the submodules.');
  }

  async submoduleSync({ paths = [], recursive = false } = {}) {
    await this.#repo.submodules.sync({ paths, recursive: recursive === true });
    return done('Copied the submodule addresses from .gitmodules into the settings.');
  }

  async submoduleDeinit({ path: target } = {}) {
    await this.#repo.submodules.deinit({ path: target });
    return done(`Deinitialized ${target}: its files are removed from the working tree, and it stays in the repository.`);
  }

  async submoduleRemove({ path: target } = {}) {
    await this.#repo.submodules.remove({ path: target });
    return done(`Removed the submodule ${target}. Commit the change to .gitmodules to finish.`);
  }

  get #automationStore() {
    return (this.#automation ??= new AutomationStore({ home: this.#services.home }));
  }

  #automationRunner() {
    return new AutomationRunner({ repo: this.#repo, env: this.#env });
  }

  #automationConfig() {
    return this.#automationStore.forRepository(mainDirectory(this.#repo));
  }

  async automation() {
    const config = this.#automationConfig();
    const runner = this.#automationRunner();
    const gitTemplate = await this.#gitCommitTemplate();
    return {
      ...config,
      commands: config.commands.map((command) => ({ ...command, ...runner.describe(command) })),
      file: this.#services.home.display(this.#automationStore.file),
      shellWarning: SHELL_WARNING,
      gitTemplate,
    };
  }

  async #gitCommitTemplate() {
    const configured = await this.#repo.git.run(['config', '--path', '--get', 'commit.template']);
    if (configured.code !== 0 || !configured.stdout.trim()) return null;
    const file = path.resolve(this.#repo.root, configured.stdout.trim());
    try {
      if (statSync(file).size > 64 * 1024) return { path: file, text: null, error: 'The file is larger than 64 KB.' };
      return { path: file, text: readFileSync(file, 'utf8').split('\n').filter((line) => !line.startsWith('#')).join('\n').trim(), error: null };
    } catch (error) {
      return { path: file, text: null, error: error.code === 'ENOENT' ? 'The file does not exist.' : error.message };
    }
  }

  async automationSave({ kind, item } = {}) {
    const saved = this.#automationStore.save(mainDirectory(this.#repo), kind, item ?? {});
    return done(`Saved “${saved.name}”.`, { item: saved });
  }

  async automationRemove({ kind, id } = {}) {
    const removed = this.#automationStore.remove(mainDirectory(this.#repo), kind, id);
    return done(`Deleted “${removed.name}”.`);
  }

  async commandRun({ id } = {}) {
    const command = this.#automationConfig().commands.find((entry) => entry.id === id);
    if (!command) throw new UsageError('That command no longer exists.');
    const result = await this.#automationRunner().runCommand(command);
    return { name: command.name, ...result };
  }

  async checksRun({ stage } = {}) {
    return this.#automationRunner().runChecks(stage, this.#automationConfig());
  }

  async templateFill({ id } = {}) {
    const template = this.#automationConfig().templates.find((entry) => entry.id === id);
    if (!template) throw new UsageError('That template no longer exists.');
    return fillTemplate(template, { branch: (await this.#repo.currentBranch()) ?? '' });
  }

  async workflowStep({ id, index } = {}) {
    const config = this.#automationConfig();
    const workflow = config.workflows.find((entry) => entry.id === id);
    if (!workflow) throw new UsageError('That workflow no longer exists.');
    const step = workflow.steps[index];
    if (!step) throw new UsageError('That step does not exist.');
    const runner = this.#automationRunner();
    if (step.kind === 'command') {
      const command = config.commands.find((entry) => entry.id === step.commandId);
      if (!command) return { status: 'failed', message: 'Its command no longer exists.' };
      const result = await runner.runCommand(command);
      return { status: result.ok ? 'ok' : 'failed', message: result.ok ? `${command.name} finished.` : `${command.name} exited with code ${result.code}.`, output: `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-60).join('\n') };
    }
    if (step.kind === 'checks') {
      const checks = await runner.runChecks(step.stage, config);
      const failed = checks.results.filter((entry) => entry.status === 'failed');
      return { status: checks.blocked ? 'failed' : 'ok', message: checks.results.length ? `${checks.results.length - failed.length} of ${checks.results.length} checks passed${failed.length ? `; failed: ${failed.map((entry) => entry.name).join(', ')}` : ''}.` : 'No checks are turned on for this stage.', checks };
    }
    if (step.kind === 'fetch') {
      const result = await this.fetch({});
      return { status: 'ok', message: result.lines?.[0]?.text ?? 'Fetched.' };
    }
    if (step.kind === 'pull') {
      const result = await this.pull({ mode: 'ff-only' });
      return { status: result.ok === false ? 'failed' : 'ok', message: result.lines?.[0]?.text ?? 'Pulled.' };
    }
    const checks = await runner.runChecks('pre-push', config);
    if (checks.blocked) return { status: 'failed', message: `Not pushed: pre-push checks failed (${checks.results.filter((entry) => entry.status === 'failed').map((entry) => entry.name).join(', ')}).`, checks };
    const result = await this.push({});
    return { status: result.ok === false ? 'failed' : 'ok', message: result.lines?.map((line) => line.text).join(' ') || 'Pushed.' };
  }

  async lfsStatus() {
    return this.#repo.lfs.status();
  }

  async lfsInstall() {
    await this.#repo.lfs.install();
    return done('Git LFS is set up for this repository.');
  }

  async lfsTrack({ pattern } = {}) {
    const value = await this.#repo.lfs.track({ pattern });
    return done(`Files matching ${value} are now stored with Git LFS. Commit .gitattributes to share the rule; files already committed keep their history.`);
  }

  async lfsUntrack({ pattern } = {}) {
    const value = await this.#repo.lfs.untrack({ pattern });
    return done(`Files matching ${value} are no longer stored with Git LFS from now on. Commit .gitattributes to share the change.`);
  }

  async lfsFetch() {
    const remote = await this.#repo.lfs.fetch();
    return done(`Downloaded the Git LFS files of this branch from ${remote}.`);
  }

  async lfsPull() {
    const remote = await this.#repo.lfs.pull();
    return done(`Downloaded the Git LFS files from ${remote} and put them in the working tree.`);
  }

  async lfsPush() {
    const remote = await this.#repo.lfs.push();
    return done(`Uploaded the Git LFS files of this branch to ${remote}.`);
  }

  async diagnostics() {
    return this.#repo.diagnostics.summary();
  }

  async diagnosticsFsck() {
    return this.#repo.diagnostics.fsck();
  }

  async diagnosticsStaleRefs() {
    return this.#repo.diagnostics.staleRemoteRefs();
  }

  async diagnosticsPrune({ remote } = {}) {
    const name = await this.#repo.diagnostics.pruneRemote({ remote });
    return done(`Removed the remote-tracking branches that no longer exist on ${name}.`);
  }

  async diagnosticsGc() {
    const { before, after } = await this.#repo.diagnostics.gc();
    return done('Git cleaned up and compressed the repository.', { before, after });
  }

  async backupCreate({ kind = 'full', parent } = {}) {
    const result = await this.#repo.backup.create({ kind, parent });
    return done(result.verification.ok ? `Saved and verified the backup at ${result.path}.` : `Saved the backup at ${result.path}, but its check found problems.`, { backup: result });
  }

  async backupInspect({ path: source } = {}) {
    return this.#repo.backup.inspect({ path: source });
  }

  async backupRestore({ source, parent, name } = {}) {
    const result = await this.#repo.backup.restore({ source, parent, name });
    return done(`Restored the backup to ${result.path}.`, { restored: result });
  }

  async noteGet({ sha } = {}) {
    return this.#repo.notes.get(sha);
  }

  async noteSet({ sha, text } = {}) {
    const note = await this.#repo.notes.set(sha, text);
    return done('Saved the note.', { note });
  }

  async noteRemove({ sha } = {}) {
    await this.#repo.notes.remove(sha);
    return done('Removed the note.');
  }

  async archiveName({ ref = 'HEAD' } = {}) {
    return { name: await this.#repo.archive.suggestName(ref) };
  }

  async exportArchive({ ref, format = 'zip', destination, prefix = null } = {}) {
    const result = await this.#repo.archive.create({ ref, format, destination, prefix: optionalText(prefix, 'prefix') ?? null });
    return done(`Saved ${result.destination}.`, { archive: result });
  }

  async signingStatus() {
    return this.#repo.signing.status();
  }

  async signingConfigure({ format, key, signCommits = true, signTags = false } = {}) {
    const status = await this.#repo.signing.configure({ format, key, signCommits: signCommits === true, signTags: signTags === true });
    return done(`Signing is set up for this repository${status.signCommits?.value === 'true' ? ': new commits will be signed' : ''}.`, { status });
  }

  async signingDisable() {
    const status = await this.#repo.signing.disable();
    return done('New commits and tags in this repository are no longer signed.', { status });
  }

  async verifySignature({ sha } = {}) {
    return this.#repo.signing.verify(sha);
  }

  async recoveryList() {
    return this.#repo.recovery.list();
  }

  async recoverStash({ sha, message = null } = {}) {
    const stash = await this.#repo.recovery.restoreStash({ sha, message: optionalText(message, 'message') ?? null });
    return done(`Restored “${stash.subject}” to the stash list. Apply it from Stashes when you are ready.`);
  }

  async previewImpact(request = {}) {
    return this.#repo.impact.preview(request);
  }

  async scanSecrets({ area = null, paths = null } = {}) {
    return this.#repo.secrets.scan({ area: optionalText(area, 'area') ?? null, paths: paths === null || paths === undefined ? null : requirePaths(paths) });
  }

  async push(request) {
    const options = { yes: true };
    const area = optionalText(request.area, 'area');
    if (area) options.areas = [area];
    else if (request.all) options.all = true;
    const remote = optionalText(request.remote, 'remote');
    if (request.setUpstream) options.setUpstream = true;
    if (remote) options.remote = remote;
    return this.#run('push', options);
  }

  async branches() {
    return this.#repo.branches.list();
  }

  async branchTree() {
    return { ...(await this.#repo.lineage.describe()), lastFetched: this.#repo.sync.lastFetched(), remotes: await this.#repo.remotes.list() };
  }

  async branchDetails({ name }) {
    if (typeof name !== 'string' || !name) throw new UsageError('Choose a branch.');
    return this.#repo.lineage.details(name);
  }

  async createBranch({ name, from = null, checkout = true, track = false, stack = false }) {
    const start = optionalText(from, 'from') ?? null;
    await this.#repo.branches.create(name, { from: start, checkout: Boolean(checkout), track: Boolean(track) });
    const base = start ? ` from "${start}"` : '';
    if (stack === true && start) {
      await this.#repo.stacks.set({ branch: name, parent: start });
      return done(checkout ? `Created "${name}" stacked on "${start}" and switched to it.` : `Created "${name}" stacked on "${start}".`);
    }
    return done(checkout ? `Created "${name}"${base} and switched to it.` : `Created "${name}"${base}.`);
  }

  async switchBranch({ name }) {
    await this.#repo.snapshots.createQuietly('switchBranch');
    await this.#repo.branches.switch(name);
    return done(`Switched to "${await this.#repo.currentBranch()}".`);
  }

  async renameBranch({ from, to }) {
    await this.#repo.branches.rename(from, to);
    return done(`Renamed "${from}" to "${to}".`);
  }

  async deleteBranch({ name, force = false }) {
    await this.#repo.branches.delete(name, { force: Boolean(force) });
    return done(`Deleted "${name}".`);
  }

  async fetch({ remote = null, background = false } = {}) {
    const before = new Set((await this.#repo.branches.list()).remote.map((branch) => branch.name));
    const result = await this.#repo.sync.fetch({ remote: optionalText(remote, 'remote') ?? null, background: background === true });
    const after = (await this.#repo.branches.list()).remote.map((branch) => branch.name);
    const added = after.filter((name) => !before.has(name));
    const removed = [...before].filter((name) => !after.includes(name));
    const changes = [added.length ? `${added.length} new remote branch${added.length === 1 ? '' : 'es'}` : null, removed.length ? `${removed.length} removed` : null].filter(Boolean).join(', ');
    return done(changes ? `Fetched: ${changes}.` : 'Fetched from the remote.', { details: result.stderr.trim(), added, removed, lastFetched: this.#repo.sync.lastFetched() });
  }

  async pull({ mode = 'ff-only' } = {}) {
    await this.#repo.snapshots.createQuietly('pull');
    let result;
    try {
      result = await this.#repo.sync.pull({ mode });
    } catch (error) {
      const conflicts = await this.#repo.conflicts.summary();
      if (conflicts.files.length) {
        return { ok: false, code: 1, conflicts, lines: [{ level: 'warn', text: `Pull stopped: ${conflicts.files.length === 1 ? '1 file has' : `${conflicts.files.length} files have`} conflicts to resolve.` }] };
      }
      throw error;
    }
    const output = `${result.stdout}\n${result.stderr}`.trim();
    return done(/Already up to date/i.test(output) ? 'Already up to date.' : 'Pulled the latest changes.', { details: output });
  }

  async log({ ref = 'HEAD', skip = 0, limit = 100, path: file = null } = {}) {
    return this.#repo.history.log({ ref, skip, limit, path: optionalText(file, 'path') ?? null });
  }

  async commitDetails({ sha }) {
    return this.#repo.history.show(sha);
  }

  async commitDiff({ sha, path: file = null, ignoreWhitespace = false }) {
    return this.#repo.history.diff(sha, optionalText(file, 'path') ?? null, { ignoreWhitespace: ignoreWhitespace === true });
  }

  async fileLog({ path: file, ref = 'HEAD', skip = 0, limit = 100 } = {}) {
    return this.#repo.inspect.fileLog({ path: file, ref: optionalText(ref, 'ref') ?? 'HEAD', skip, limit });
  }

  async fileDiff({ sha, path: file, original = null, ignoreWhitespace = false } = {}) {
    return this.#repo.inspect.fileDiff({ sha, path: file, original: optionalText(original, 'original') ?? null, ignoreWhitespace: ignoreWhitespace === true });
  }

  async blame({ path: file, rev = null, ignoreWhitespace = false, detectMoves = false } = {}) {
    return this.#repo.inspect.blame({ path: file, rev: optionalText(rev, 'rev') ?? null, ignoreWhitespace: ignoreWhitespace === true, detectMoves: detectMoves === true });
  }

  async compare({ from, to, mode = 'direct', path: folder = null } = {}) {
    return this.#repo.inspect.compare({ from, to, mode, path: optionalText(folder, 'path') ?? null });
  }

  async compareDiff({ base, to, path: file, original = null, ignoreWhitespace = false } = {}) {
    return this.#repo.inspect.compareDiff({ base, to, path: file, original: optionalText(original, 'original') ?? null, ignoreWhitespace: ignoreWhitespace === true });
  }

  async stashes() {
    return this.#repo.stashes.list();
  }

  async stashSave({ message = '', includeUntracked = false } = {}) {
    await this.#repo.stashes.save({ message: optionalText(message, 'message') ?? '', includeUntracked: Boolean(includeUntracked) });
    return done('Stashed your changes; the working tree is clean.');
  }

  async stashApply({ ref }) {
    await this.#repo.snapshots.createQuietly('stashApply');
    await this.#repo.stashes.apply(ref);
    return done(`Applied ${ref}; it is kept in the list.`);
  }

  async stashPop({ ref }) {
    await this.#repo.snapshots.createQuietly('stashPop');
    await this.#repo.stashes.pop(ref);
    return done(`Applied and removed ${ref}.`);
  }

  async stashDrop({ ref }) {
    await this.#repo.stashes.drop(ref);
    return done(`Dropped ${ref}.`);
  }

  async stashDiff({ ref, ignoreWhitespace = false }) {
    return this.#repo.stashes.diff(ref, { ignoreWhitespace: ignoreWhitespace === true });
  }

  async conflicts() {
    return this.#repo.conflicts.summary();
  }

  async conflictFile({ path: file }) {
    return this.#repo.conflicts.file(file);
  }

  async resolveConflict({ path: file, content, take } = {}) {
    if (take !== undefined && !['current', 'incoming', 'delete'].includes(take)) throw new UsageError('Choose "current", "incoming" or "delete".');
    if (content !== undefined && typeof content !== 'string') throw new UsageError('The resolved content must be text.');
    const result = await this.#repo.conflicts.resolve({ path: file, content, take });
    const left = (await this.#repo.conflicts.summary()).files.length;
    return done(result.resolution === 'deleted' ? `Resolved ${result.path} by deleting it.` : `Resolved ${result.path}.`, { left });
  }

  async continueOperation() {
    const result = await this.#repo.conflicts.continue();
    if (result.stoppedAgain) return done(`The next step stopped with conflicts in ${result.files.length === 1 ? '1 file' : `${result.files.length} files`}.`, { summary: result });
    return done(result.finished ? 'Finished. The conflicts are resolved and committed.' : 'Continued.', { summary: result });
  }

  async abortOperation() {
    await this.#repo.snapshots.createQuietly('abortOperation');
    const operation = this.#repo.operationInProgress();
    const summary = await this.#repo.conflicts.abort();
    return done(`Aborted the ${operation}. Everything is back as it was before.`, { summary });
  }

  async merge({ ref, noFastForward = false } = {}) {
    await this.#repo.snapshots.createQuietly('merge');
    return this.#mayConflict(async () => {
      const result = await this.#operations.merge({ ref, noFastForward: Boolean(noFastForward) });
      if (result.upToDate) return done(`Already up to date: "${ref}" has nothing new for this branch.`);
      const output = `${result.stdout}\n${result.stderr}`;
      return done(/Fast-forward/.test(output) ? `Fast-forwarded to "${ref}".` : `Merged "${ref}" into "${await this.#repo.currentBranch()}".`, { details: output.trim() });
    }, 'Merge');
  }

  async rebase({ onto } = {}) {
    await this.#repo.snapshots.createQuietly('rebase');
    return this.#mayConflict(async () => {
      const result = await this.#operations.rebase({ onto });
      const output = `${result.stdout}\n${result.stderr}`;
      return done(/is up to date/i.test(output) ? `Already based on "${onto}".` : `Rebased "${await this.#repo.currentBranch()}" onto "${onto}".`, { details: output.trim(), rewritten: !/is up to date/i.test(output) });
    }, 'Rebase');
  }

  async snapshots() {
    const settings = await this.#repo.snapshots.settings();
    const { snapshots } = await this.#repo.snapshots.list({ worktree: this.#repo.root });
    return { ...settings, snapshots, lastError: this.#repo.snapshots.lastError };
  }

  async snapshotDetails({ sha } = {}) {
    return this.#repo.snapshots.details({ sha });
  }

  async snapshotDiff({ sha, path: file } = {}) {
    return this.#repo.snapshots.diff({ sha, path: file });
  }

  async snapshotCreate({ reason = 'manual' } = {}) {
    if (!['manual', 'autosave'].includes(reason)) throw new UsageError('Snapshots can only be taken by you or automatically.');
    const result = await this.#repo.snapshots.create({ reason, force: reason === 'manual' });
    const text = result.created ? 'Saved a snapshot of your uncommitted work.' : { clean: 'There is no uncommitted work to save.', unchanged: 'Nothing changed since the last snapshot.', off: 'Snapshots are off for this repository.', unborn: 'Make a first commit before taking snapshots.' }[result.why];
    return done(text, result);
  }

  async snapshotSettings({ enabled, days = null } = {}) {
    const settings = await this.#repo.snapshots.configure({ enabled, days });
    if (settings.enabled) await this.#repo.snapshots.prune();
    return done(settings.enabled ? `Snapshots are on. They are kept for ${settings.days} days.` : 'Snapshots are off. Existing snapshots are kept until you delete them.', { settings });
  }

  async snapshotRemove({ sha, all = false } = {}) {
    const result = all === true ? await this.#repo.snapshots.removeAll() : await this.#repo.snapshots.remove({ sha });
    return done(result.removed === 1 ? 'Deleted the snapshot.' : `Deleted ${result.removed} snapshots.`, result);
  }

  async stacks() {
    return this.#repo.stacks.list();
  }

  async stackSet({ branch, parent = null } = {}) {
    const result = await this.#repo.stacks.set({ branch, parent });
    return done(parent ? `"${branch}" is now stacked on "${parent}".` : `"${branch}" is no longer part of a stack.`, result);
  }

  async stackPlan({ branch = null } = {}) {
    return this.#repo.stacks.plan({ branch });
  }

  async stackRestack({ branch = null } = {}) {
    await this.#repo.snapshots.createQuietly('rebase');
    const result = await this.#repo.stacks.restack({ branch });
    if (result.stopped) {
      const files = result.conflicts.files.length;
      const have = files === 1 ? '1 file has' : `${files} files have`;
      return { ok: false, code: 1, ...result, lines: [{ level: 'warn', text: `Restacking stopped at "${result.stopped.branch}": ${have} conflicts. Resolve them, continue, then restack again for the rest.` }] };
    }
    if (!result.moved.length) return done('The stack is already up to date.', result);
    const count = result.moved.length === 1 ? '1 branch' : `${result.moved.length} branches`;
    return done(`Restacked ${count}: ${result.moved.map((entry) => entry.branch).join(', ')}.`, result);
  }

  async stackPush({ branches } = {}) {
    const result = await this.#repo.stacks.push({ branches });
    const pushed = result.results.filter((entry) => entry.pushed);
    const failed = result.results.filter((entry) => !entry.pushed);
    const lines = [
      ...(pushed.length ? [{ level: 'success', text: `Force-pushed ${pushed.map((entry) => entry.branch).join(', ')}.` }] : []),
      ...failed.map((entry) => ({ level: 'warn', text: `Did not push "${entry.branch}": ${entry.reason}.` })),
    ];
    return { ok: failed.length === 0, code: failed.length ? 1 : 0, lines, ...result };
  }

  async #releaseContext(component) {
    const { config } = await this.#services.loader.load(this.#repo);
    let paths = [];
    if (component !== null) {
      const area = config.areas.find((entry) => entry.name === component);
      if (!area) throw new UsageError(`There is no component "${component}".`);
      paths = area.paths;
    }
    const merged = (await this.#repo.git.output(['tag', '--merged', 'HEAD'])).split('\n').filter(Boolean);
    const versions = merged.map((tag) => parseVersion(tag, component)).filter(Boolean).sort(compareVersions);
    const current = versions.at(-1) ?? null;
    const range = current ? [`refs/tags/${current.tag}..HEAD`] : ['HEAD'];
    const log = await this.#repo.git.output(['log', '--no-merges', '--format=%H%x1f%h%x1f%B%x1e', ...range, '--', ...paths.map((entry) => `:(top,literal)${entry}`)], { trim: false });
    const commits = log
      .split('\x1e')
      .map((record) => record.replace(/^\n/, ''))
      .filter(Boolean)
      .map((record) => {
        const [sha, short, message] = record.split('\x1f');
        return parseCommit({ sha, short, message });
      });
    return { config, component, paths, current, commits, components: config.areas.map((entry) => entry.name) };
  }

  async #releaseLinks() {
    const remotes = await this.#repo.remotes.list();
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    if (!remote) return null;
    const url = (await this.#repo.git.run(['remote', 'get-url', remote])).stdout.trim();
    const target = detectHosting(url);
    if (!target?.supported) return null;
    const base = `https://github.com/${target.owner}/${target.repo}`;
    return { commits: `${base}/commit`, pulls: `${base}/pull`, compare: `${base}/compare` };
  }

  #packageFile(component, paths) {
    if (component !== null) {
      const folder = paths.find((entry) => entry.endsWith('/'));
      return folder ? `${folder}package.json` : null;
    }
    return 'package.json';
  }

  async releasePlan({ component = null } = {}) {
    const context = await this.#releaseContext(component);
    const bump = suggestBump(context.current, context.commits, { prefix: component ? `${component}@v` : 'v' });
    const links = await this.#releaseLinks();
    const version = bump.next;
    const date = new Date().toISOString().slice(0, 10);
    const notes = version ? renderNotes({ version, date, commits: context.commits, links, previous: context.current?.tag ?? null }) : '';
    const packageFile = this.#packageFile(component, context.paths);
    let packageVersion = null;
    if (packageFile && existsSync(path.join(this.#repo.root, packageFile))) {
      try {
        packageVersion = JSON.parse(readFileSync(path.join(this.#repo.root, packageFile), 'utf8')).version ?? null;
      } catch {
        packageVersion = null;
      }
    }
    return {
      component,
      components: context.components,
      current: context.current?.tag ?? null,
      next: bump.next,
      level: bump.level,
      preStable: bump.preStable,
      first: bump.first,
      reasons: bump.reasons.map(({ short, subject }) => ({ short, subject })),
      commits: context.commits.map(({ short, subject, type, breaking, conventional }) => ({ short, subject, type, breaking, conventional })),
      notes,
      changelog: { path: 'CHANGELOG.md', exists: existsSync(path.join(this.#repo.root, 'CHANGELOG.md')) },
      packageJson: packageVersion !== null ? { path: packageFile, version: packageVersion } : null,
      branch: await this.#repo.currentBranch(),
      github: Boolean(links),
    };
  }

  async releaseApply({ component = null, version, notes, changelog = false, packageJson = false, tag = true, push = false } = {}) {
    const context = await this.#releaseContext(component);
    const parsed = parseVersion(version, component);
    if (!parsed) throw new UsageError(component ? `Use a version like ${component}@1.2.0.` : 'Use a version like v1.2.0 or 1.2.0.');
    if (context.current && compareVersions(parsed, context.current) <= 0) throw new UsageError(`${version} is not newer than ${context.current.tag}.`);
    if ((await this.#repo.git.run(['show-ref', '--verify', '--quiet', `refs/tags/${version}`])).code === 0) throw new WorkflowError(`The tag ${version} already exists.`);
    if (typeof notes !== 'string' || !notes.trim()) throw new UsageError('Write the release notes first.');
    if (this.#repo.operationInProgress()) throw new WorkflowError(`A ${this.#repo.operationInProgress()} is in progress.`);
    const lines = [];
    const files = [];
    if (changelog === true) {
      const file = path.join(this.#repo.root, 'CHANGELOG.md');
      writeFileSync(file, prependChangelog(existsSync(file) ? readFileSync(file, 'utf8') : '', `${notes.trim()}\n`));
      files.push('CHANGELOG.md');
    }
    if (packageJson === true) {
      const relative = this.#packageFile(component, context.paths);
      const file = relative ? path.join(this.#repo.root, relative) : null;
      if (!file || !existsSync(file)) throw new UsageError('There is no package.json to update.');
      const text = readFileSync(file, 'utf8');
      const plain = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
      const updated = text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${plain}$2`);
      if (updated === text && !text.includes(`"version": "${plain}"`)) throw new WorkflowError(`${relative} has no "version" field to update.`);
      writeFileSync(file, updated);
      files.push(relative);
    }
    if (files.length) {
      const literal = files.map((file) => `:(top,literal)${file}`);
      const added = await this.#repo.git.run(['add', '--', ...literal]);
      if (added.code !== 0) throw new WorkflowError(`Could not stage ${files.join(', ')}: ${added.stderr.trim()}`);
      const message = `chore(release): ${version}`;
      const committed = await this.#repo.git.run(['commit', '-m', message, '--', ...literal]);
      if (committed.code !== 0) throw new WorkflowError(`Could not commit the release files: ${(committed.stderr || committed.stdout).trim().split('\n').pop()}`, { hint: `${files.join(' and ')} ${files.length === 1 ? 'was' : 'were'} updated on disk; commit ${files.length === 1 ? 'it' : 'them'} yourself, or discard the change.` });
      lines.push({ level: 'success', text: `Committed ${files.join(' and ')} as “${message}”.` });
    }
    if (tag === true) {
      await this.#repo.tags.create({ name: version, target: 'HEAD', message: notes.trim(), keepHashLines: true });
      lines.push({ level: 'success', text: `Tagged ${version}.` });
    }
    let pushed = null;
    if (push === true) {
      const branch = await this.#repo.currentBranch();
      const target = branch ? await this.#repo.remotes.pushTarget(branch) : null;
      if (files.length) {
        if (!target) lines.push({ level: 'warn', text: `Did not push ${branch ?? 'HEAD'}: it has no upstream. Push it first, then the tag.` });
        else {
          const result = await this.#repo.git.run(['push', '--porcelain', target.remote, `HEAD:${target.ref}`]);
          if (result.code !== 0) lines.push({ level: 'warn', text: `Did not push ${branch}: ${(result.stderr || result.stdout).trim().split('\n').pop()}` });
          else lines.push({ level: 'success', text: `Pushed ${branch}.` });
        }
      }
      if (tag === true) {
        const remotes = await this.#repo.remotes.list();
        const remote = target?.remote ?? (remotes.includes('origin') ? 'origin' : remotes[0]);
        if (!remote) lines.push({ level: 'warn', text: 'Did not push the tag: no remote is configured.' });
        else {
          await this.#repo.tags.push({ name: version, remote });
          pushed = remote;
          lines.push({ level: 'success', text: `Pushed the tag ${version} to ${remote}.` });
        }
      }
    }
    return { ok: !lines.some((line) => line.level === 'warn'), code: 0, lines, version, files, tagged: tag === true, pushed, branch: await this.#repo.currentBranch() };
  }

  async forecast({ target = null } = {}) {
    if (target !== null && target !== undefined) return this.#repo.forecast.check(target);
    return this.#repo.forecast.scan();
  }

  async pullFrom({ branch, mode = 'merge', noFastForward = false } = {}) {
    await this.#repo.snapshots.createQuietly('pullFrom');
    if (!['merge', 'rebase'].includes(mode)) throw new UsageError('Choose merge or rebase.');
    if (typeof branch !== 'string' || !branch || branch.startsWith('-')) throw new UsageError('Choose a branch to pull from.');
    const current = await this.#repo.currentBranch();
    if (!current) throw new UsageError('HEAD is detached: there is no branch to pull into.');
    if (branch === current) throw new UsageError(`"${branch}" is the branch you are on.`, { hint: 'Use Pull to bring in its upstream, or choose another branch.' });
    const { local, remote } = await this.#repo.branches.list();
    const tracked = remote.find((entry) => entry.name === branch);
    if (!tracked && !local.some((entry) => entry.name === branch)) throw new UsageError(`There is no branch "${branch}".`, { hint: 'Fetch first if it was created on the remote recently.' });
    if (tracked) {
      await this.#repo.sync.fetch({ remote: tracked.remote });
      const after = (await this.#repo.branches.list()).remote;
      if (!after.some((entry) => entry.name === branch)) throw new WorkflowError(`"${branch}" no longer exists on ${tracked.remote}.`, { hint: 'It was deleted on the remote. Choose another branch.' });
    }
    const result = mode === 'rebase' ? await this.rebase({ onto: branch }) : await this.merge({ ref: branch, noFastForward });
    if (!tracked || !result.ok) return { ...result, fetched: tracked?.remote ?? null };
    return { ...result, fetched: tracked.remote, lines: [{ level: 'info', text: `Fetched the latest "${branch}" from ${tracked.remote}.` }, ...result.lines] };
  }

  async cherryPick({ sha } = {}) {
    return this.#mayConflict(async () => {
      await this.#operations.cherryPick({ sha });
      return done(`Copied the commit onto "${(await this.#repo.currentBranch()) ?? 'HEAD'}".`);
    }, 'Cherry-pick');
  }

  async revert({ sha } = {}) {
    return this.#mayConflict(async () => {
      await this.#operations.revert({ sha });
      return done('Added a commit that undoes it.');
    }, 'Revert');
  }

  async reset({ sha, mode = 'mixed' } = {}) {
    await this.#repo.snapshots.createQuietly('reset');
    await this.#operations.reset({ sha, mode });
    const kept = { soft: 'Its changes are staged.', mixed: 'Its changes are kept as unstaged changes.', hard: 'The working tree now matches it exactly.' }[mode];
    return done(`Reset "${(await this.#repo.currentBranch()) ?? 'HEAD'}" to ${String(sha).slice(0, 7)}. ${kept}`);
  }

  async reflog({ ref = 'HEAD', skip = 0, limit = 100 } = {}) {
    const page = await this.#repo.reflog.entries({ ref, skip, limit });
    return { refs: await this.#repo.reflog.refs(), ...page, branch: await this.#repo.currentBranch() };
  }

  async reflogResetPreview({ sha } = {}) {
    return this.#repo.reflog.resetPreview(sha);
  }

  async reflogReset({ sha, mode = 'mixed' } = {}) {
    await this.#repo.snapshots.createQuietly('reflogReset');
    if (!['soft', 'mixed', 'hard'].includes(mode)) throw new UsageError('Choose soft, mixed or hard.');
    const preview = await this.#repo.reflog.resetPreview(sha);
    if (mode === 'hard' && preview.changes.tracked + preview.changes.untracked > 0) {
      throw new WorkflowError('A hard reset is refused while there are uncommitted changes.', {
        hint: 'Commit or stash them first, or choose Soft or Mixed, which keep them. A recovery branch changes nothing at all.',
      });
    }
    return this.reset({ sha: preview.target.sha, mode });
  }

  async lastCommit() {
    return this.#operations.lastCommit();
  }

  async undoLastCommit({ sha = null } = {}) {
    const last = await this.#operations.undoLastCommit({ sha: optionalText(sha, 'sha') ?? null });
    return done(`Undid “${last.subject}”. Its changes are staged, ready to commit again.`, { undone: last });
  }

  async amend({ message = null } = {}) {
    if (this.#isolated(await this.#services.loader.load(this.#repo))) {
      throw new WorkflowError('Amending is not available with isolated staging.', { hint: 'Commit the component normally instead.' });
    }
    await this.#operations.amend({ message: message === null ? null : optionalText(message, 'message') ?? '' });
    return done('Amended the last commit.');
  }

  async discard({ paths } = {}) {
    await this.#repo.snapshots.createQuietly('discard');
    const result = await this.#operations.discard({ paths: requirePaths(paths) });
    const count = result.tracked.length + result.untracked.length;
    const where = result.untracked.length && result.trashed ? ' New files were moved to the Trash.' : '';
    return done(`Discarded the changes in ${count === 1 ? '1 file' : `${count} files`}.${where}`, result);
  }

  async cleanPreview() {
    return { ...(await this.#repo.clean.preview()), trash: Boolean(this.#trash) };
  }

  async cleanContents({ path: folder } = {}) {
    return this.#repo.clean.contents(folder);
  }

  async clean({ entries, includeIgnored = false } = {}) {
    await this.#repo.snapshots.createQuietly('clean');
    const result = await this.#repo.clean.moveToTrash({ entries, includeIgnored: includeIgnored === true, trash: this.#trash });
    return done(`Moved ${result.moved.length === 1 ? '1 item' : `${result.moved.length} items`} to the Trash.`, result);
  }

  async #restoreTarget(target) {
    if (target !== 'worktree' && this.#isolated(await this.#services.loader.load(this.#repo))) {
      throw new WorkflowError('Restoring into the staging area is not available with isolated staging.', { hint: 'Restore to the working tree, then stage the files for their component.' });
    }
    return target;
  }

  async restorePreview({ sha, paths, target = 'worktree' } = {}) {
    return this.#repo.restore.preview({ sha, paths, target: await this.#restoreTarget(target) });
  }

  async restoreDiff({ sha, path: file, target = 'worktree', ignoreWhitespace = false } = {}) {
    return this.#repo.restore.diff({ sha, path: file, target, ignoreWhitespace: ignoreWhitespace === true });
  }

  async diffBlob({ rev, path: file } = {}) {
    return this.#repo.blobs.read({ rev, path: file });
  }

  async restore({ sha, paths, target = 'worktree', acknowledged = [] } = {}) {
    await this.#repo.snapshots.createQuietly('restore');
    const result = await this.#repo.restore.apply({ sha, paths, target: await this.#restoreTarget(target), acknowledged });
    if (result.restored.length === 0) return done('Nothing to restore: the files already match that commit.', result);
    const where = { worktree: 'in the working tree', index: 'in the staging area', both: 'in the working tree and the staging area' }[target];
    return done(`Restored ${result.restored.length === 1 ? '1 file' : `${result.restored.length} files`} ${where}.`, result);
  }

  async worktrees() {
    return { worktrees: await this.#repo.worktrees.list() };
  }

  async createWorktree({ path: folder, mode, branch, base } = {}) {
    const created = await this.#repo.worktrees.create({ path: folder, mode, branch, base });
    return done(`Created a worktree at ${created.path}.`, { worktree: created });
  }

  async worktreeRemovePreview({ path: folder } = {}) {
    return { ...(await this.#repo.worktrees.removePreview({ path: folder })), trash: Boolean(this.#trash) };
  }

  async removeWorktree({ path: folder, method, fingerprint } = {}) {
    const result = await this.#repo.worktrees.remove({ path: folder, method, fingerprint, trash: this.#trash });
    const how = { trash: ' Its folder is in the Trash.', stash: result.stash ? ' Its changes were stashed first.' : '', remove: '', force: '' }[result.method];
    return done(`Removed the worktree at ${result.path}.${how}`, result);
  }

  async worktreePrunePreview() {
    return this.#repo.worktrees.prunePreview();
  }

  async pruneWorktrees() {
    const result = await this.#repo.worktrees.prune();
    return done(result.pruned.length ? `Forgot ${result.pruned.length === 1 ? '1 stale worktree' : `${result.pruned.length} stale worktrees`}.` : 'There were no stale worktrees.', result);
  }

  async forcePush() {
    const target = await this.#operations.forcePush();
    return done(`Force-pushed "${target.branch}" to ${target.remote}.`);
  }

  async deleteRemoteBranch({ name } = {}) {
    const result = await this.#operations.deleteRemoteBranch({ name });
    return done(`Deleted "${result.branch}" on ${result.remote}.`);
  }

  async tags() {
    return { tags: await this.#repo.tags.list(), remotes: await this.#repo.remotes.list() };
  }

  async createTag({ name, target = 'HEAD', message = '' } = {}) {
    await this.#repo.tags.create({ name, target: optionalText(target, 'target') ?? 'HEAD', message: optionalText(message, 'message') ?? '' });
    return done(`Created tag "${name}".`);
  }

  async deleteTag({ name } = {}) {
    await this.#repo.tags.delete(name);
    return done(`Deleted tag "${name}" here. Copies already pushed stay on the remote.`);
  }

  async pushTag({ name = null, remote } = {}) {
    await this.#repo.tags.push({ name: optionalText(name, 'name') ?? null, remote });
    return done(name ? `Pushed tag "${name}" to ${remote}.` : `Pushed all tags to ${remote}.`);
  }

  async deleteRemoteTag({ name, remote } = {}) {
    await this.#repo.tags.deleteRemote({ name, remote });
    return done(`Deleted tag "${name}" on ${remote}.`);
  }

  async remotes() {
    return this.#repo.remotes.details();
  }

  async addRemote({ name, url } = {}) {
    await this.#repo.remotes.add(name, this.#remoteUrl(url));
    return done(`Added remote "${name}".`);
  }

  async renameRemote({ from, to } = {}) {
    await this.#repo.remotes.rename(from, to);
    return done(`Renamed remote "${from}" to "${to}".`);
  }

  async removeRemote({ name } = {}) {
    await this.#repo.remotes.remove(name);
    return done(`Removed remote "${name}" and its remote branches from this repository.`);
  }

  async setRemoteUrl({ name, url } = {}) {
    await this.#repo.remotes.setUrl(name, this.#remoteUrl(url));
    return done(`Changed the address of "${name}".`);
  }

  #remoteUrl(url) {
    return parseCloneSource(url).url;
  }

  async #mayConflict(task, label) {
    const busy = this.#repo.operationInProgress();
    try {
      return await task();
    } catch (error) {
      if (busy) throw error;
      const conflicts = await this.#repo.conflicts.summary();
      if (conflicts.files.length) {
        return { ok: false, code: 1, conflicts, lines: [{ level: 'warn', text: `${label} stopped: ${conflicts.files.length === 1 ? '1 file has' : `${conflicts.files.length} files have`} conflicts to resolve.` }] };
      }
      throw error;
    }
  }

  #isolated(loaded) {
    return loaded.config.staging?.mode === 'isolated';
  }

  #file(entry) {
    return {
      path: entry.path.text,
      original: entry.originalPath?.text ?? null,
      kind: entry.kind,
      areas: entry.areas,
      staged: isStaged(entry),
      stagedChange: isStaged(entry) ? STAGED_LABELS[entry.x] ?? 'changed' : null,
      unstaged: hasWorktreeChange(entry),
      change: hasWorktreeChange(entry) ? describeChange(entry) : null,
      conflicted: entry.kind === 'unmerged',
      nested: isNestedRepository(entry),
    };
  }

  async #sharedStaging(config, branch) {
    const repo = this.#repo;
    const analysis = await analyzeStaged(repo, config.areas);
    if (analysis.files.length === 0) return { mode: 'shared', files: [], components: [], suggestion: null };
    const scope = resolveScope(analysis);
    const groups = componentGroups(analysis, config);
    return {
      mode: 'shared',
      files: analysis.files.map((file) => ({ path: file.path.text, status: file.status, areas: file.areas })),
      components: groups.length > 1
        ? groups.map((group) => ({
            name: group.name.startsWith(':') ? null : group.name,
            label: group.label,
            count: group.files.length,
            paths: group.files.map((file) => file.path.text),
          }))
        : [],
      suggestion: {
        type: config.commit.suggestType
          ? suggestCommitType({
              files: analysis.files,
              branch,
              whitespaceOnly: await repo.index.stagedChangesAreWhitespaceOnly(),
              types: config.commit.types.map((entry) => entry.type),
            })
          : null,
        scope: scope.kind === 'detected' ? scope.scope : null,
        scopeCandidates: scope.kind === 'multiple' ? scope.candidates.map((area) => area.scope) : [],
      },
    };
  }

  async #isolatedStaging(config, branch) {
    const { areas } = await new StagingStore(this.#repo).list(config);
    const types = config.commit.types.map((entry) => entry.type);
    return {
      mode: 'isolated',
      areas: areas.map((entry) => ({
        name: entry.name,
        configured: Boolean(entry.area),
        scope: entry.area?.scope ?? entry.name,
        files: entry.files.map((file) => ({ path: file.path.text, status: file.status })),
        conflicts: entry.conflicts.map((conflict) => conflict.path),
        error: entry.error,
        suggestion: entry.files.length && config.commit.suggestType
          ? suggestCommitType({ files: entry.files, branch, types })
          : null,
      })),
    };
  }

  async #pushPreview(config, branch, upstream) {
    const repo = this.#repo;
    const unavailable = (reason) => ({ available: false, reason });
    if (!branch) return unavailable('HEAD is detached: there is no branch to push.');
    if (!(await repo.headCommit())) return unavailable(`Branch "${branch}" has no commits yet.`);
    const remotes = await repo.remotes.list();
    if (remotes.length === 0) return unavailable('No Git remote is configured (git remote add origin <url>).');

    let destination;
    let exclude;
    let remote;
    let ahead = null;
    let behind = null;
    if (upstream) {
      const target = await repo.remotes.pushTarget(branch);
      if (!target) return unavailable(`Git cannot tell where "git push" would send "${branch}" (upstream ${upstream}); check push.default.`);
      remote = target.remote;
      destination = (await repo.remotes.pushDestination()) ?? upstream;
      const counts = destination === upstream ? await repo.remotes.aheadBehind() : await repo.remotes.aheadBehind('@{push}');
      ahead = counts?.ahead ?? null;
      behind = counts?.behind ?? null;
      exclude = [target.tracking];
    } else {
      const resolved = await repo.remotes.defaultRemote(branch, remotes);
      remote = resolved.remote ?? remotes[0];
      destination = `${remote}/${branch}`;
      ahead = await repo.remotes.countUnpushedCommits(remote);
      exclude = [`--remotes=${remote}`];
    }

    const commits = ahead === 0 ? [] : await listUnpushedCommits(repo, config, exclude);
    const choices = pushChoices(commits, config).map((choice) => {
      const plan = planPush(commits, choice.name);
      return {
        name: choice.name,
        label: choice.label,
        count: choice.count,
        dependencies: plan.dependencies.map((commit) => commit.short),
        dependencyGroups: choice.dependencyGroups,
        tip: plan.tip.short,
      };
    });
    return {
      available: true,
      branch,
      remote,
      remotes,
      upstream,
      destination,
      ahead,
      behind,
      diverged: Boolean(ahead && behind),
      componentPush: config.areas.length > 0 && new Set(choices.map((choice) => choice.tip)).size > 1,
      commits: commits.map((commit) => ({ short: commit.short, subject: commit.subject, groups: groupsOf(commit) })),
      choices,
    };
  }

  async #run(id, options) {
    const logger = createMemoryLogger();
    const sink = {
      chunks: [],
      write(chunk) {
        this.chunks.push(String(chunk));
        return true;
      },
    };
    const runner = new WorkflowRunner({
      cwd: this.#repo.root,
      env: { ...this.#env, GIT_TERMINAL_PROMPT: '0' },
      logger,
      services: this.#services,
      terminal: { stdin: 'ignore', stdout: sink, stderr: sink },
    });
    const code = await runner.run(id, options);
    const lines = logger.lines.filter((line) => line.level !== 'raw');
    const git = sink.chunks.join('').trim();
    if (git) lines.push({ level: 'git', text: git });
    return { ok: code === 0, code, lines };
  }
}
