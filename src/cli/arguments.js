import { parseArgs } from 'node:util';
import { UsageError } from '../utils/errors.js';

export const USAGE = `Usage: git-workflow <command> [options]

Smart Git Workflow for monorepos. With the shell integration installed, the familiar
commands start it:   git add .    git commit    git push

Commands:
  add [.]        Choose a project area, preview, and stage only its changes
  commit         Inspect the index, detect the scope, build a Conventional Commit
  push           Show the destination and ahead/behind state, push after confirmation
  init           Propose a configuration for this repository (asks first; written to
                 ~/.git-workflow/config/repositories/, never into the repository)
  repo           Register and manage repositories (see "Repository registration" below)
  status         Repository, branch, upstream and changes per project area
  config         Validate and display the active configuration
  doctor         Diagnose Node.js, Git, shell integration, hooks and conflicts
  help           Show this help (also --help)
  version        Show the version (also --version)

Options for add:
  --area <name>              Stage this area without the menu ("all" for everything)
  --include-partial          With --yes: also stage the rest of partially staged files
  -y, --yes                  Do not ask for confirmation

Options for commit:
  -t, --type <type>          Commit type
  -m, --message <text>       Commit description (only the description)
  -s, --scope <scope>        Use this scope instead of the detected one
      --no-scope             Create a scope-less commit
      --breaking             Mark as a breaking change ("!")
      --breaking-description <text>  Adds a "BREAKING CHANGE:" footer
      --body <text>          Optional body (may contain newlines)
      --footer <text>        Optional footer (e.g. "Closes #123")
  -y, --yes                  No questions: warnings are printed, the commit is created

Options for push:
  -y, --yes                  Push without the confirmation menu
      --set-upstream         With --yes: allow setting the upstream for a new branch
      --remote <name>        Remote for a branch without upstream

Options for init:  -y, --yes   Write the proposal without asking
Options for config: --json     Print the normalized configuration as JSON

Repository registration (stored in ~/.git-workflow/config/repositories/, never in the repository):
  repo register [<path>]     Register the Git repository at <path> (default: current directory)
  repo list                  List registered repositories
  repo show [<repo>]         Show the configuration of a registered repository
  repo update [<repo>] ...   Change its project areas and settings
  repo unregister [<repo>]   Remove its registration (the repository is not changed)
  <repo> is a repository path (default: current directory) or a name from "repo list".

Options for repo register / repo update:
      --area <name>=<path>[,<path>...]   Set an area's paths (creates the area; repeatable)
      --scope <name>=<scope>             Set an area's commit scope
      --description <name>=<text>        Set an area's description
      --remove-area <name>               Remove an area (update only)
      --type <type>                      Commit types for this repository (repeatable;
                                         replaces the list; "type: description" allowed)
      --set <key>=<value>                commit.suggestType, commit.allowCustomType,
                                         commit.confirm, commit.maxHeaderLength,
                                         push.confirm, state.ttlHours, workflow.mode
      --unset <key>                      Remove an override (also: commit.type)
      --no-detect                        register: do not propose areas from the layout
  -y, --yes                              register / unregister: do not ask for confirmation
      --json                             list / show: print JSON

Bypass the workflow at any time with:  command git <args>
`;

const COMMON = { help: { type: 'boolean', short: 'h' } };

const COMMAND_OPTIONS = {
  add: {
    ...COMMON,
    area: { type: 'string' },
    'include-partial': { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
  },
  commit: {
    ...COMMON,
    type: { type: 'string', short: 't' },
    message: { type: 'string', short: 'm' },
    scope: { type: 'string', short: 's' },
    'no-scope': { type: 'boolean' },
    breaking: { type: 'boolean' },
    'breaking-description': { type: 'string' },
    body: { type: 'string' },
    footer: { type: 'string' },
    yes: { type: 'boolean', short: 'y' },
  },
  push: {
    ...COMMON,
    yes: { type: 'boolean', short: 'y' },
    'set-upstream': { type: 'boolean' },
    remote: { type: 'string' },
  },
  init: { ...COMMON, yes: { type: 'boolean', short: 'y' } },
  repo: {
    ...COMMON,
    area: { type: 'string', multiple: true },
    scope: { type: 'string', multiple: true },
    description: { type: 'string', multiple: true },
    'remove-area': { type: 'string', multiple: true },
    type: { type: 'string', multiple: true },
    set: { type: 'string', multiple: true },
    unset: { type: 'string', multiple: true },
    'no-detect': { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
    json: { type: 'boolean' },
  },
  status: COMMON,
  config: { ...COMMON, json: { type: 'boolean' } },
  doctor: COMMON,
  help: COMMON,
  version: COMMON,
};

const ALIASES = { '--help': 'help', '-h': 'help', '--version': 'version', '-v': 'version' };

/**
 * Parse argv (without "node" and the script path).
 * @param {string[]} argv
 * @returns {{ command: string, options: Record<string, unknown> }}
 */
export function parseArguments(argv) {
  const [first, ...rest] = argv;
  if (first === undefined) return { command: 'help', options: {} };
  const command = ALIASES[first] ?? first;
  const spec = COMMAND_OPTIONS[command];
  if (!spec) {
    throw new UsageError(`Unknown command "${first}".`, {
      hint: 'Run "git-workflow help" to see the available commands.',
    });
  }

  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: spec, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error.message.replace(/\. To specify.*$/s, '.'), {
      hint: `Run "git-workflow help" for the options of "${command}".`,
    });
  }
  const { values, positionals } = parsed;
  if (values.help) return { command: 'help', options: {} };

  if (command === 'repo') return { command, options: repoOptions(values, positionals) };

  if (command === 'add') {
    if (positionals.length > 1 || (positionals.length === 1 && positionals[0] !== '.')) {
      throw new UsageError(
        `"git-workflow add" only supports "." (got: ${positionals.join(' ')}).`,
        {
          hint: 'To stage specific paths, use native Git: command git add <paths>',
        },
      );
    }
  } else if (positionals.length > 0) {
    throw new UsageError(`Unexpected argument(s) for "${command}": ${positionals.join(' ')}`, {
      hint: `For native Git behaviour use: command git ${command} ${positionals.join(' ')}`,
    });
  }

  if (command === 'commit' && values['no-scope'] && values.scope !== undefined) {
    throw new UsageError('Use either --scope or --no-scope, not both.');
  }

  const options = {
    area: values.area,
    yes: Boolean(values.yes),
    type: values.type,
    message: values.message,
    scope: values.scope,
    noScope: Boolean(values['no-scope']),
    breaking: Boolean(values.breaking),
    breakingDescription: values['breaking-description'],
    body: values.body,
    footer: values.footer,
    setUpstream: Boolean(values['set-upstream']),
    includePartial: Boolean(values['include-partial']),
    json: Boolean(values.json),
    remote: values.remote,
  };
  for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key];
  return { command, options };
}

const REPO_ALLOWED = {
  register: ['area', 'scope', 'description', 'type', 'set', 'unset', 'no-detect', 'yes'],
  list: ['json'],
  show: ['json'],
  update: ['area', 'scope', 'description', 'remove-area', 'type', 'set', 'unset'],
  unregister: ['yes'],
};

/** Options of "git-workflow repo <subcommand> [<repo>]". */
function repoOptions(values, positionals) {
  const [subcommand, target, ...extra] = positionals;
  const allowed = REPO_ALLOWED[subcommand];
  if (!allowed) {
    throw new UsageError(
      subcommand ? `Unknown repo command "${subcommand}".` : 'Missing repo command.',
      { hint: `Use one of: ${Object.keys(REPO_ALLOWED).map((name) => `repo ${name}`).join(', ')}` },
    );
  }
  if (extra.length > 0 || (subcommand === 'list' && target !== undefined)) {
    throw new UsageError(
      `Unexpected argument(s) for "repo ${subcommand}": ${(subcommand === 'list' ? [target, ...extra] : extra).join(' ')}`,
    );
  }
  const misplaced = Object.keys(values).filter((key) => key !== 'help' && !allowed.includes(key));
  if (misplaced.length > 0) {
    throw new UsageError(
      `"repo ${subcommand}" does not accept ${misplaced.map((key) => `--${key}`).join(', ')}.`,
      { hint: 'Run "git-workflow help" for the repo options.' },
    );
  }
  const options = {
    subcommand,
    target,
    areas: values.area,
    scopes: values.scope,
    descriptions: values.description,
    removeAreas: values['remove-area'],
    types: values.type,
    set: values.set,
    unset: values.unset,
    noDetect: Boolean(values['no-detect']),
    yes: Boolean(values.yes),
    json: Boolean(values.json),
  };
  for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key];
  return options;
}
