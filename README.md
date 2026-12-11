# Smart Git Workflow

An interactive, area-aware Git workflow, installed once for your user account and used
in every repository you register (`git-workflow repo register`). You keep typing the
commands you already know:

```bash
git add .
git commit
git push
```

A shell function in Zsh or Bash turns these three exact commands into guided steps:

- `git add .` stages one project area, after a preview.
- `git commit` reads the index, detects the scope and builds a
  [Conventional Commit](https://www.conventionalcommits.org/).
- `git push` shows exactly what will be pushed and where.

Every other Git command runs natively and untouched.

**Nothing lives inside your repositories.** The program, its configuration and its saved
state are all in `~/.git-workflow/`. Repositories get no files, no dependencies, no
`package.json` changes, no hooks and no Git configuration.

The tool never resets, stashes, force-pushes, skips hooks (`--no-verify`) or changes your
Git configuration. When Git's state is ambiguous it asks; it never guesses.

## Contents

1. [What it does](#1-what-it-does)
2. [Requirements](#2-requirements)
3. [Installation](#3-installation)
4. [Configuration](#4-configuration)
5. [Workflow](#5-workflow)
   - [Isolated staging areas (one per component)](#isolated-staging-areas-one-per-component)
6. [Commands](#6-commands)
7. [Conventional Commits](#7-conventional-commits)
8. [Shell integration](#8-shell-integration)
9. [Security](#9-security)
10. [Troubleshooting](#10-troubleshooting)
11. [Uninstallation](#11-uninstallation)
12. [Known limitations](#12-known-limitations)
13. [Architecture](#13-architecture)
14. [Development and tests](#14-development-and-tests)

## 1. What it does

### `git add .`

- Shows a summary of the changes in each project area.
- You pick an area and see the exact files that will be staged.
- Nothing is staged until you confirm.
- Partially staged files, nested repositories and conflicts are protected.

### `git commit`

- Reads the **index**, which is the source of truth.
- One area: the scope is detected. Several areas: you choose.
- Warns about staged files outside the area you selected and about partially staged files.
- Suggests a type, asks only for the description, then shows a preview.

### `git push`

- Shows the branch, remote, upstream and ahead/behind counts.
- When the unpushed commits belong to several components, asks which component to push and
  lists every earlier commit that Git must publish with it.
- A diverged branch is explained and never pushed.
- Pushing waits for your confirmation.

## 2. Requirements

| Requirement | Version             | Check            |
| ----------- | ------------------- | ---------------- |
| Node.js     | **26** or newer     | `node --version` |
| Git         | 2.31 or newer       | `git --version`  |
| Shell       | Zsh 5+ or Bash 3.2+ | `echo $SHELL`    |
| OS          | macOS or Linux      |                  |

The only runtime dependency is `@inquirer/prompts`, installed inside `~/.git-workflow`.

## 3. Installation

From a copy of the sources (or from `~/.git-workflow` itself, to update in place):

```bash
./install.sh                  # installs into ~/.git-workflow, then asks before editing ~/.zshrc
exec $SHELL                   # or open a new terminal
git-workflow doctor           # verify the setup
```

### Layout

```text
~/.git-workflow/
├── bin/git-workflow.js           the CLI
├── src/                          implementation
├── shell/                        git-workflow.zsh, git-workflow.bash
├── templates/                    global.config, repository.conf.example
├── node_modules/                 runtime dependency only
├── config/
│   ├── global/config             your defaults (created once, never overwritten)
│   └── repositories/*.conf       one file per repository
├── state/                        saved "git add ." selections (mode 0700)
├── tests/, vitest.config.js      the test suite
├── install.sh, uninstall.sh
└── README.md
```

### What the installer does

1. Checks for Git, Node.js 26+ and npm.
2. Copies the program files into `~/.git-workflow` (`--prefix DIR` to change it). Only its
   own program files are replaced; `config/` and `state/` are never touched.
3. Runs `npm ci --omit=dev --ignore-scripts` there. No package install scripts run.
4. Creates `config/global/config` from the template **only if it does not exist**.
5. Detects the shell from `$SHELL` (`--shell zsh|bash` to override) and picks the startup
   file: `${ZDOTDIR:-$HOME}/.zshrc`, or for Bash `~/.bashrc` (`~/.bash_profile` on macOS
   when it exists). `--rc-file PATH` overrides it.
6. Shows the exact block and asks before writing (`--yes` skips the question). A uniquely
   named backup is written first.
7. Appends the block, or, when a block from an earlier installation exists, **replaces it
   in place**. There is never a second entry. A file with broken or duplicated markers is
   left alone.
8. Warns about anything that would stop the function from working, such as `alias git=...`.

Running it again changes nothing. `--no-shell` installs the files without touching any
startup file; `--print` shows the block so you can add it yourself:

```bash
# >>> git-workflow >>>
# Interactive Git workflow for: git add . / git commit / git push
# Managed by /Users/you/.git-workflow/install.sh — remove with /Users/you/.git-workflow/uninstall.sh
export GIT_WORKFLOW_HOME='/Users/you/.git-workflow'
[ -f "$GIT_WORKFLOW_HOME/shell/git-workflow.zsh" ] && . "$GIT_WORKFLOW_HOME/shell/git-workflow.zsh"
# <<< git-workflow <<<
```

The installer ignores `GIT_WORKFLOW_HOME` from the environment, so an older installation
exported by your current shell is never written to.

### Setup notes

- **Oh My Zsh:** load the block _after_ `oh-my-zsh.sh`.
- **nvm / fnm:** load the Node manager _before_ the block, or set
  `GIT_WORKFLOW_NODE=/path/to/node` (version 26 or newer).
- **macOS:** Bash 3.2 is supported. The installer never creates `~/.bash_profile`,
  because doing so would stop Bash from reading `~/.profile`.
- Existing aliases and functions (`alias gs="git status"`, `gco() { git checkout "$@"; }`)
  keep working: they call `git`, which passes everything except the three forms to Git.

### Checking that it is active

- Zsh: `whence -w git` prints `git: function`.
- Bash: `type -t git` prints `function`.

Tab completion for `git` keeps working in both shells.

## 4. Configuration

Configuration lives only in `~/.git-workflow/config/`. **The workflow runs only in
registered repositories**: until a repository is registered, `git add .`, `git commit` and
`git push` are plain Git there. Register one with `git-workflow repo register` (see
[Repository registration](#repository-registration)).

Inside a registered repository, everything else is optional:

- Without `[area]` sections, areas are detected from npm/yarn/pnpm workspaces and the
  top-level folders, and a notice says so.
- Without `[commit] type` lines, the 11 standard commit types are used.

The files use **Git's config syntax** and are read with `git config --file`, so no Node.js,
Python or other parser is involved and you can edit them with `git config --file F ...`.

| File                                  | Contains                                             |
| ------------------------------------- | ---------------------------------------------------- |
| `config/global/config`                | Defaults for every repository: types, preferences    |
| `config/repositories/<any-name>.conf` | One repository: match lines, areas, scopes, overrides |

To create a repository file, register the repository with `git-workflow repo register`
(see [Repository registration](#repository-registration)) or run `git-workflow init`
inside it. Both propose areas from the layout, show the file, and write it to
`config/repositories/` only after you confirm. They never overwrite a file and never write
into the repository.

### Repository registration

A registration is an ordinary repository file whose match line is
`path:<absolute Git root>`: the resolved root of the repository's **main** working tree.
It is therefore found from any subdirectory and from every linked worktree, and two
repositories with the same directory name are never confused.

```bash
git-workflow repo register [<path>]       # default: the current directory
git-workflow repo register --from <name>  # repository moved: keep that registration
git-workflow repo list [--json]           # * marks the repository you are in
git-workflow repo show [<repo>] [--json]  # the effective configuration
git-workflow repo update [<repo>] <changes>
git-workflow repo unregister [<repo>]     # removes only the .conf file
```

`<repo>` is a repository path (default: the current directory) or a registration name from
`repo list`. A registered repository that was moved or deleted can still be shown or
unregistered by its old path or by name.

`register` checks that the path exists, is a directory and belongs to a Git working tree
(a subdirectory or a linked worktree resolves to the main working tree's root). It then
proposes areas detected from the layout, or uses the areas you give, and asks before writing
(`--yes` skips the question; `--no-detect` registers without areas). Registering a
repository that already has a `path:` registration is refused and changes nothing.

`register` and `update` accept the same settings as the file itself:

| Option                                | Effect                                                    |
| ------------------------------------- | --------------------------------------------------------- |
| `--area NAME=PATH[,PATH...]`          | Set the area's paths; creates the area (scope = name)     |
| `--scope NAME=SCOPE`                  | Set the area's commit scope                               |
| `--description NAME=TEXT`             | Set the area's description                                |
| `--remove-area NAME`                  | Remove the area (`update` only)                           |
| `--type TYPE` (repeatable)            | Replace this repository's commit types (`deploy: text` allowed) |
| `--set KEY=VALUE`                     | `commit.suggestType`, `commit.allowCustomType`, `commit.confirm`, `commit.maxHeaderLength`, `push.confirm`, `state.ttlHours`, `staging.mode`, `workflow.mode` |
| `--unset KEY`                         | Remove an override (also `commit.type`) so the global value applies |

```bash
git-workflow repo register ~/work/shop --area web=apps/web/ --area api=apps/api/ --scope api=server
git-workflow repo update shop-1a2b3c4d --area docs=docs/,README.md --set commit.confirm=false
```

Changes are made with `git config --file` on a temporary copy, validated exactly as the
workflow loads the file, and only then moved into place: an invalid change leaves the file
byte-for-byte unchanged. Comments and anything you edited by hand are kept.

In a repository that is not registered (default mode `configured`):

- `git add .`, `git commit` and `git push` (through the shell integration) run native Git,
  exactly as if git-workflow were not installed.
- `git-workflow add|commit|push`, run directly, stops without changing anything and prints
  the exact `git-workflow repo register <root>` command.
- `git-workflow config`, `status` and `doctor` report that it is not registered.
- An invalid configuration file (the global file, or another repository's file) does not
  block it: the shell integration prints a warning and runs native Git. In a registered
  repository the same problem stops the command, and nothing is done.

To use the workflow in every repository without registering, set `mode = on`
(see [Modes](#modes)).

### Repository identification

Each repository file says which repositories it is for with `match` lines. Directory
names alone are never used.

| Match                       | Applies to                                                                 |
| --------------------------- | -------------------------------------------------------------------------- |
| `path:<directory>`          | That repository (main directory or `.git` directory) **and all of its linked worktrees** |
| `remote:<url>`              | Every clone whose remote points there. SSH, HTTPS and `git@` forms, `.git`, user names, ports and case are ignored. |
| `root-commit:<commit id>`   | Every repository containing that root commit (7+ hex digits)               |

- The most specific kind wins: `path` over `remote` over `root-commit`.
- Two files matching at the **same** level is an error that names both files. The tool
  never guesses, and nothing is staged.
- Two repositories called `shop` in different folders are different repositories; give
  each a `path:` match.
- Worktrees share their repository's configuration, but each worktree keeps its own saved
  selection.
- Credentials in remote URLs are dropped when URLs are compared and never stored.

### Example: a repository file

```ini
[repository]
	match = path:~/work/shop
	match = remote:git@github.com:acme/shop.git

[area "frontend"]
	path = frontend/
	scope = frontend

[area "backend"]
	path = backend/
	scope = api

[area "ci"]
	path = .github/
	scope = ci

[commit]
	type = feat
	type = fix
	type = deploy: Deployment changes
```

### Areas

Each area is a `[area "<name>"]` section with one or more `path` lines, an optional
`scope` (default: the area name) and an optional `description`.

Paths are relative to the repository root:

- A trailing `/` means a directory.
- A path containing `*`, `?` or `[` is a Git glob, and `**` matches across directories
  (`apps/*/package.json`).
- Every other path is literal, so spaces, unicode and leading `-` or `:` are safe. Quote
  values with spaces: `path = "my app/"`.
- Paths may not contain `..`, be absolute, or use pathspec magic.

Two areas may share one scope. The names `all` and `cancel` are reserved. Areas belong
only in repository files.

### Settings

Every setting can be placed in the global file and overridden in a repository file. A
repository's `type` lines replace the global list.

| Setting                  | Default  | Meaning                                                                    |
| ------------------------ | -------- | -------------------------------------------------------------------------- |
| `commit.type`            | 11 types | Menu order, one line each: `type = feat` or `type = wip: Work in progress` |
| `commit.suggestType`     | `true`   | Suggest a type from the staged files and the branch name.                 |
| `commit.confirm`         | `true`   | Ask "Create commit?" after the preview. The preview is always shown.      |
| `commit.allowCustomType` | `true`   | Offer "custom" in the menu and accept types that are not configured.      |
| `commit.maxHeaderLength` | `100`    | Longest allowed header, including type and scope.                         |
| `push.confirm`           | `true`   | Ask "Push changes?" before pushing.                                       |
| `state.ttlHours`         | `24`     | Ignore a `git add .` selection older than this.                           |
| `staging.mode`           | `shared` | `shared` (Git's index) or `isolated` (one staging area per component).    |
| `workflow.mode`          | `configured` | `on`, `configured` or `off`; see below.                               |

Booleans accept Git's spellings (`true/false`, `yes/no`, `on/off`, `1/0`). Unknown keys and
invalid values are all reported at once, with the file name.

### Modes

| Mode           | `git add .` / `git commit` / `git push`                                |
| -------------- | ---------------------------------------------------------------------- |
| `configured` (default) | Start it only in registered repositories (those with a repository file). |
| `on`           | Start the workflow in every repository, registered or not; unregistered ones use detected areas. |
| `off`          | Never; native Git runs.                                                |

The mode is resolved as: `GIT_WORKFLOW_MODE` (this shell) → the repository file →
the global file → `configured`. When the mode says a repository is not handled, exactly the native
command you typed runs.

### Environment variables

| Variable                  | Purpose                                                       |
| ------------------------- | ------------------------------------------------------------- |
| `GIT_WORKFLOW_MODE`       | Mode for this shell; overrides the files. `off` skips the CLI entirely. |
| `GIT_WORKFLOW_HOME`       | Installation, configuration and state directory (set by the startup block). |
| `GIT_WORKFLOW_NODE`       | The Node.js binary to use. Default: `node`.                   |
| `GIT_WORKFLOW_GIT_BINARY` | Absolute path of the Git executable the CLI runs.             |
| `GIT_WORKFLOW_DEBUG=1`    | Print stack traces for unexpected errors.                     |
| `NO_COLOR`                | Disable colours.                                              |

## 5. Workflow

The transcripts below are real output, with colours removed.

### `git add .`

```text
╭──────────────────────────────────────────────╮
│              SMART GIT WORKFLOW              │
├──────────────────────────────────────────────┤
│                                              │
│  Git changes detected:                       │
│                                              │
│    frontend:  1 file                         │
│    backend:   3 files                        │
│    package:   —                              │
│    docs:      —                              │
│                                              │
│  modified 3 · untracked 1                    │
│                                              │
╰──────────────────────────────────────────────╯
? Select project area:
  frontend  1 file
❯ backend   3 files
  package   no changes
  docs      no changes
  all       4 files
  cancel

╭──────────────────────────────────────────────╮
│            STAGE BACKEND: 3 FILES            │
├──────────────────────────────────────────────┤
│                                              │
│  modified  backend/auth.js                   │
│  modified  backend/server.js                 │
│  new       backend/session.js                │
│                                              │
│  Equivalent to: git add -- backend/          │
│                                              │
╰──────────────────────────────────────────────╯
✔ Stage 3 files from backend? Yes
✔ Successfully staged backend changes. (3 files)
ℹ Selected scope: backend
  → Next: git commit
```

**The summary** counts modified, untracked, deleted and renamed files, plus files that are
already staged. When you run the command inside an area's directory, that area is
preselected.

**Exact staging.** Exactly the previewed paths are staged, passed to Git as literal
NUL-separated pathspecs. Files outside the area are never touched, and neither is anything
already staged.

**Partially staged files are excluded by default.** A partially staged file is one you
staged in part (for example with `git add -p`) and then changed again. To include it, answer
the question or pass `--include-partial`.

**Other protections:**

- Files with conflict markers block staging.
- Nested repositories are never staged.
- Ignored files stay ignored.

**The selection is saved.** The chosen area goes into `~/.git-workflow/state/`, one file
per worktree, never into the repository. `git commit` uses it to offer committing only
this latest selection (see [Committing part of what is staged](#committing-part-of-what-is-staged)).

#### Staging any combination: areas, files, hunks

Below the areas, the menu offers:

| Entry                      | Stages                                                            |
| -------------------------- | ----------------------------------------------------------------- |
| `Several areas…`           | Any combination of areas (checkbox)                               |
| `Choose files…`            | Individual files from any directory, grouped by area (checkbox)   |
| `Choose changes (hunks)…`  | Pick modified files, then Git's own `git add --patch` asks hunk by hunk |

Without the menu: `--area` can be repeated, and `--path` stages any file or directory
(repeatable, relative to the current directory, names with spaces are fine):

```bash
git-workflow add . --area docker --area infrastructure --yes
git-workflow add . --path "docs/my notes.md" --path config.yaml --yes
```

Native Git keeps working for everything else, since only the exact `git add .` is
intercepted: `git add <paths>`, `git add -p`, `git add -i`.

### `git commit`

```text
╭──────────────────────────────────────────────╮
│              CREATE GIT COMMIT               │
├──────────────────────────────────────────────┤
│                                              │
│  Staged changes:                             │
│                                              │
│    backend:   3 files                        │
│                                              │
│  modified 2 · added 1                        │
│                                              │
╰──────────────────────────────────────────────╯
ℹ Detected scope: backend
Suggested commit type: feat (the branch name "feature/authentication" starts with "feature")
✔ Select commit type: fix
✔ Enter commit description: authentication endpoint path
╭──────────────────────────────────────────────╮
│                COMMIT PREVIEW                │
├──────────────────────────────────────────────┤
│                                              │
│  Type:  fix                                  │
│  Scope: backend                              │
│                                              │
│  Description:                                │
│  authentication endpoint path                │
│                                              │
│  Final commit message:                       │
│                                              │
│  fix(backend): authentication endpoint path  │
│                                              │
╰──────────────────────────────────────────────╯
? Create commit?
❯ Yes
  Edit message
  Cancel
✔ Created commit 16c147a: fix(backend): authentication endpoint path
  → Next: git push
```

#### The scope comes from the index

The scope is computed from what is actually staged, whoever staged it: this tool,
`git add -p`, or an IDE.

| What is staged                                      | Result                              |
| --------------------------------------------------- | ----------------------------------- |
| One area, or overlapping areas that share one scope | The scope is detected.              |
| Several areas, or some files outside every area     | You choose (menu below).            |
| No file belongs to an area                          | A custom scope, or no scope at all. |

A commit without a scope looks like `fix: resolve validation error`.

```text
Multiple project areas detected.
? Select commit scope:
❯ backend
  frontend
 ── other areas ──
  package
  docs
 ──────────────
  custom
  no scope
  cancel
```

#### Inconsistency warnings

These come before any other question, with the choices **Review staged changes**,
**Continue** and **Cancel**. They appear when:

- Staged files are outside the area chosen in `git add .`.
- Staged files also have unstaged changes. Only the staged part would be committed.

#### Type suggestion

The suggestion is deterministic and does not use AI. The first rule that applies wins:

| Staged files or context                              | Suggests                                |
| ---------------------------------------------------- | --------------------------------------- |
| All are tests                                        | `test`                                  |
| All are CI configuration                             | `ci`                                    |
| All are documentation                                | `docs`                                  |
| All are build or dependency files                    | `build`                                 |
| All are pure renames                                 | `refactor`                              |
| Only whitespace changed in modified files            | `style`                                 |
| Otherwise, the branch prefix (`feature/`, `fix/`, …) | The matching type (`feature/` → `feat`) |

The suggested type appears first in the menu, marked "(suggested)". It is only a default:
any type can be chosen, and **custom** lets you type your own.

#### Committing part of what is staged

Git keeps **one** staging area (the index) per working tree, and `git commit` records all of
it. Staging `frontend/` and, later, `infrastructure/` therefore puts both in the next commit.
That is Git working as designed, not a malfunction.

`git commit` commits one component at a time; the others **stay staged** for a later
commit. When the index holds changes from several components, it lists every one of them,
in configuration order, and you pick which to commit. Nothing is pre-selected from your
last `git add`, so you decide the order:

```text
? What do you want to commit?
❯ front
  back
  infra
  Cancel (nothing is committed; the index is unchanged)
```

After `infra` is committed, the next `git commit` lists only `front` and `back`. When only
one component is staged, it is committed without the menu. Staged files outside every
component appear as `(no component)`.

Without the menu, select with `--area` and `--path` (both repeatable, combinable):

```bash
git-workflow commit --area backend -t fix -m "token refresh" --yes
git-workflow commit --path "docs/my notes.md" -t docs -m "notes" --yes
git-workflow commit --area docker --path .github --path config.yaml -t build -m "pipeline" --yes
```

How it works: a temporary index is built from `HEAD` plus the selected entries of the real
index, and a normal `git commit` runs with `GIT_INDEX_FILE` pointing at it. This is the same
mechanism Git uses for `git commit --only`, with one important difference: the files are
committed **as staged**, not as they are in the working tree. So:

- hunks staged with `git add -p` are committed as staged; their unstaged hunks are not;
- the real index is never modified: unselected files stay staged with the same content;
- unstaged and untracked changes are never touched; nothing is reset, stashed or unstaged;
- a rename is committed whole when either of its paths is selected;
- hooks and signing run as usual. If a hook re-adds files (a formatter, for example), the
  commit contains its changes and the index is updated to match, so nothing appears undone;
- the temporary index lives in the system temp directory and is deleted afterwards.

Check the result with `git show --stat` and `git diff HEAD^ HEAD`; `git diff --staged`
shows what is still waiting.

#### Description and message editing

You type only the description. These inputs are refused:

- Empty input.
- Multi-line input.
- Input that already starts with `type(scope):`, so prefixes are never duplicated.

**Edit message** lets you change the description, type or scope. It also lets you add a
multi-line body or a footer (`Closes #123`), or mark a breaking change, which adds `!` and a
`BREAKING CHANGE:` footer. Multi-line text is preserved exactly.

#### Safety

- **The index is checked twice.** It is fingerprinted when the analysis starts. If another
  process changes it while you answer the questions, nothing is committed.
- **Unstaged changes** are never added.
- **Hooks** run normally. If a hook fails, your staged changes and the selection are kept.
- **Signing** (`commit.gpgsign`, including the SSH and X.509 formats) is done by Git. The
  preview shows it, and a signing failure is explained.
- **A missing identity** is reported before any question. The tool never sets `user.name`.
- **A merge, cherry-pick or revert** that is in progress without conflicts is handed to
  native `git commit`, so Git's prepared message is kept.
- **Unresolved conflicts** stop the commit.
- **A detached HEAD** produces a warning.

### `git push`

```text
╭──────────────────────────────────────────────────╮
│                     GIT PUSH                     │
├──────────────────────────────────────────────────┤
│                                                  │
│  Branch:          feature/authentication         │
│  Remote:          origin  ../remote.git          │
│  Upstream:        origin/feature/authentication  │
│  Commits to push: 1                              │
│                                                  │
╰──────────────────────────────────────────────────╯
✔ Push changes? Yes
✔ Pushed "feature/authentication" to origin/feature/authentication.
```

What happens depends on the branch state, as of the last fetch:

| Branch state                               | What happens                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Ahead                                      | Asks for confirmation, then runs `git push`.                                                                                      |
| Up to date, or behind                      | Reports "Nothing to push" and suggests `git pull`. It does not pull.                                                              |
| **Diverged**                               | Explains the situation and suggests `git pull --rebase`, `git pull`, or `git log --left-right` to inspect. **Nothing is pushed.** |
| No upstream                                | Offers `git push --set-upstream <remote> HEAD`.                                                                                   |
| Triangular workflow (`remote.pushDefault`) | Counts against the real push destination (`@{push}`).                                                                             |

**Push failures** are classified and explained: authentication, network, rejected
(non-fast-forward), protected branch, or a hook. Credentials in remote URLs are never
printed.

**The tool never fetches**, because fetching changes remote-tracking refs. Run `git fetch`
first if you want fresh counts.

#### Pushing one component at a time

When the unpushed commits belong to more than one component, `git push` asks which one to
push. Components are listed in configuration order, never in commit order, and nothing is
pre-selected:

```text
? What do you want to push?
❯ front  (2 unpushed commits)
  back   (1 unpushed commit)
  infra  (1 unpushed commit)
  Cancel (nothing is pushed)
```

**What Git can and cannot do.** All components share one branch, so its history is one
chain of commits. Git publishes a commit by moving the remote branch to it, and a branch
always contains everything before that commit. A commit therefore **cannot be pushed
without the unpushed commits before it**. git-workflow never reorders, rebases or
rewrites commits to get around this. Instead it pushes the branch **up to the selected
component's last unpushed commit**, and tells you exactly which earlier commits of other
components go with it:

```text
A --- B --- C --- D --- E        A: on the remote   B, E: front   C: back   D: infra

push infra   →  publishes B, C, D   (B and C are listed as dependencies; E stays local)
push back    →  publishes B, C      (B is a dependency; D and E stay local)
push front   →  publishes B ... E   (its last commit is E)
```

```text
│  Selected component: infra                                             │
│  Commits to push:                                                      │
│    - infra: 1 commit                                                   │
│  Additional dependent commits (they come first in the branch history,  │
│  so Git must publish them too; they become available on origin/main):  │
│    - front: 1 commit                                                   │
│    - back: 1 commit                                                    │
│  Stays unpushed: front (1)                                             │
? Proceed with push?
❯ Yes, push all required commits (3)
  Cancel
```

The menu shows, for each component, whether it can be pushed on its own or which earlier
commits it would publish. To keep components independently pushable, push each one soon
after committing it, or commit components in the order you intend to push them.

- **Which commits belong to a component:** every commit that changes a file under the
  component's configured paths, matched by Git like `git add` and `git commit` do. A
  commit changing several components counts for each and is marked as shared. Merge
  commits, empty commits and commits changing files outside every component are listed as
  `(other commits)`.
- **"Unpushed"** means not on the push destination (`@{push}` / upstream) as of the last
  fetch. Without an upstream, it means not on any branch of the chosen remote; after the
  push, the new remote branch becomes the upstream.
- **The push** is `git push <remote> <commit>:refs/heads/<branch>`: a normal fast-forward
  push. Hooks run, nothing is forced, and a remote that moved on rejects it.
- **No menu** when the choice would not change anything: all commits belong to one
  component, or every component's last commit is the same one, such as a single commit
  touching all of them. The usual confirmation is shown instead.
- **Without a terminal:** `git-workflow push --yes --area infra` (dependencies are
  printed), or `--all` to push every commit. `--yes` alone never pushes several components.

### Non-interactive use

Without a terminal, every question needs a flag. When a flag is missing, the error names
the flag that is needed:

```bash
git-workflow add . --area backend --yes
git-workflow commit --type fix --message "authentication endpoint path" --yes
git-workflow commit --area backend --type fix --message "only the backend part" --yes
git-workflow commit -t feat -m "new login" --breaking --breaking-description "v1 removed" \
  --body $'First line\nSecond line' --footer "Closes #42" --yes
git-workflow push --yes --area backend   # one component (+ the commits before it)
git-workflow push --yes --all            # every unpushed commit
```

### Isolated staging areas (one per component)

By default a repository has **one** staging area (Git's index), as in plain Git. With
`staging.mode = isolated`, every component (project area) gets **its own, independent
staging area**. Staging or committing one component never changes another one's staged
changes, and `git commit` opens a **Component Commit Manager** where you pick exactly one
component to commit. Everything stays in one repository, one branch, one normal history.

#### Setup

```bash
git-workflow repo register ~/work/shop                      # if not registered yet
git-workflow repo update ~/work/shop --set staging.mode=isolated
```

Components are the repository's areas; add or change them at any time without touching
the program:

```bash
git-workflow repo update --area front=front/ --area back=back/ --area infra=infra/ --area docks=docks/
git-workflow repo update --area shared=package.json,.github/,scripts/ --scope shared=repo
```

which is stored as:

```ini
[area "front"]
	path = front/
[area "shared"]
	path = package.json
	path = .github/
	scope = repo
[staging]
	mode = isolated
```

**Files outside every component** (root `README.md`, monorepo scripts, ...) are never
routed silently. Either give them a component (as `shared` above), or name one when
staging: `git add --to docs README.md`. A file that matches two components needs `--to`
too. When any file cannot be assigned, nothing at all is staged.

**Path rules** (the same for `git add`, `git commit` and `git push`):

- **Nested components:** the most specific one wins. With `front/` and `front/shared/`,
  `front/shared/x.ts` belongs to `shared` only. The same path in two components, or
  overlapping globs, stays ambiguous.
- **Globs and literal names:** a path containing `*`, `?` or `[` is a glob. Write
  `literal:cfg/a[1].txt` for a file whose name contains those characters, or `glob:` to
  force a pattern.
- **Letter case:** paths are case-sensitive, even on macOS. `repo register` and
  `repo update` warn about an area path that matches no file, for example `Front/` when
  the directory is `front/`.

#### Staging

```bash
git add front/                  # → front's staging area
git add back/ infra/            # → back's and infra's areas (each file to its own)
git add -p back/src/auth.ts     # chosen hunks → back's area
git add --to docs README.md     # a file outside the components
git add .                       # the usual menu; the choice goes to its component(s)
git-workflow stage <path>...    # the same without the shell integration
```

In such a repository, the shell integration sends `git add <paths>` to git-workflow. In
other repositories it runs exactly the native command. Forms that cannot be honoured per
component (`-A`, `-u`, `-i`, `-N`, ...) are refused; `command git add ...` still stages
into Git's shared index when you really want that.

#### Committing: the Component Commit Manager

```text
? What do you want to commit?
❯ front
  back
  infra
  Cancel (nothing is committed; the index is unchanged)
```

Only components with staged changes are listed (an out-of-date one is shown but cannot be
chosen). `git commit` then shows the chosen component's staged files with line counts,
asks for the type and description, shows the Conventional Commit
preview, and commits **only that staging area**. The scope is the component's scope.
Without a terminal: `git-workflow commit --area back -t feat -m "user endpoints" --yes`.

#### Inspecting and unstaging

```bash
git-workflow staged                    # every area: staged files, or OUT OF DATE / UNREADABLE
git-workflow staged back               # back's staged files and its index file
git-workflow staged back --diff        # the staged patch (--stat for a summary)
git-workflow staged --json
git-workflow unstage back/src/auth.ts  # remove from whichever area has it
git-workflow unstage --area infra      # clear one area
```

Unstaging never touches the working tree. Native `git status`, `git diff --staged`,
`git restore --staged` and IDEs only see Git's shared index, not the component areas.

#### How it works

Each area is a real Git index file, used through `GIT_INDEX_FILE`, so staging is plain
`git add` / `git add -p` and every Git rule (renames, deletions, modes, untracked files,
`.gitignore`) applies unchanged. The files live outside the repository:

```text
~/.git-workflow/state/staging/<worktree id>/<component>.index   the area's index
~/.git-workflow/state/staging/<worktree id>/<component>.json    the HEAD tree it is based on
```

- **HEAD synchronization.** An area holds "base tree + its staged changes". When HEAD moves
  (another component's commit, a native commit, a pull, a branch switch), the area is
  re-based onto the new HEAD before use: each staged change is carried over. When HEAD
  changed the same path differently, the area is reported **out of date** for that path
  and left untouched; drop the path with `unstage` and stage it again.
- **Commit.** `git commit` runs normally, so hooks, `commit.gpgsign`, `commit-msg` and
  `post-commit` all apply, with `GIT_INDEX_FILE` pointing at a temporary copy of the
  re-based area. The tree is therefore HEAD plus exactly that component's changes, and the
  parent is the current HEAD. Only after success is the area cleared. The other areas'
  index files are not written by the commit.
- **Git's shared index** (`.git/index`) is updated for the committed paths only where it
  still matched the old HEAD, so a native `git status` shows no phantom "staged undo".
  Changes you staged there with native Git are kept and reported.
- **Concurrency.** Staging and committing take a per-worktree lock
  (`…/<worktree id>/.lock`); a second git-workflow process refuses instead of interleaving.
  A lock left by a process that no longer exists is taken over.
- **Refusals.** No component commit while a merge, rebase, cherry-pick, revert or `am` is
  in progress (Git would add extra parents): finish it with native Git first. The areas are
  kept. An area with unreadable metadata or objects removed by `git gc` is reported and
  never committed; the other areas keep working.

#### Recovery

| Situation | What to do |
| --- | --- |
| `OUT OF DATE` for a path | `git-workflow unstage --area <c> <path>`, then stage it again |
| `UNREADABLE` metadata | The index is kept: `GIT_INDEX_FILE=<index file> git diff --cached HEAD` shows what it holds; re-stage, then `git-workflow unstage --area <c>` |
| Missing objects after `git gc` | Re-stage the files (`git add <path>`); the content is taken from the working tree again |
| Stale lock after a crash | Removed automatically; otherwise delete `…/staging/<worktree id>/.lock` when no git-workflow runs |
| Move a component's staged changes to Git's index | `GIT_INDEX_FILE=<index file> git diff --cached HEAD --binary \| command git apply --cached` |
| Repository moved or renamed | `git-workflow repo register --from <old registration>` in the new directory: asks first (`--yes` skips the question), then keeps the settings and the staged component changes, also those of linked worktrees (the "not registered" error names the registration; run the printed `git worktree repair` command for linked worktrees) |
| `.git/index` locked after a commit | The commit stands; run the printed `command git -C <root> --literal-pathspecs reset -q -- <paths>` when the other Git process is done (`--literal-pathspecs` keeps a name like `a[1].txt` from also matching `a1.txt`) |
| Turn the feature off | `git-workflow repo update --set staging.mode=shared` (stored areas are kept, not deleted) |

## 6. Commands

```text
git-workflow add [.]      choose an area, preview, stage
git-workflow commit       detect scope from the index, build a Conventional Commit
git-workflow push         pick a component, show what is published, push after confirmation
git-workflow init         propose a repository file (in ~/.git-workflow) and ask first
git-workflow repo ...     register | list | show | update | unregister repositories
git-workflow stage <path> isolated staging: stage into the path's component area (-p, --to)
git-workflow unstage      isolated staging: unstage paths, or clear an area (--area)
git-workflow staged       isolated staging: list areas, or one area's files (--diff, --stat)
git-workflow status       branch, upstream, and staged/unstaged/untracked per area
git-workflow config       show the matching files, mode and settings (--json)
git-workflow doctor       diagnose Node.js, Git, shell integration, hooks, conflicts
git-workflow --help | --version
```

### What `doctor` checks

It exits with 1 if any check fails.

- The installation directory and the global configuration file.
- The Node.js version.
- Which `git` binary is used, including wrappers that would recurse.
- The Git version.
- The shell integration, and conflicting `alias git=` lines or functions in startup files.
- `GIT_WORKFLOW_MODE`.
- The repository, which configuration file matches it (and how), and the active mode.
- Git aliases for `add`, `commit` and `push`, which Git ignores.
- `core.hooksPath` and the hooks Git will run, including hooks that are not executable.
- The signing program and the commit identity.

### Exit codes

| Code | Meaning                |
| ---- | ---------------------- |
| 0    | Done                   |
| 1    | Error                  |
| 2    | Usage or configuration |
| 3    | Cancelled by the user  |
| 128  | Not a repository       |
| 130  | Ctrl+C                 |

Cancelling exits non-zero, so `git add . && git commit` stops when you cancel.

## 7. Conventional Commits

```text
<type>(<scope>)!: <description>

<body>

BREAKING CHANGE: <text>
<footer>
```

- `!` and `BREAKING CHANGE:` appear only for breaking changes.
- The body and footer are optional.

Each paragraph goes to Git as a separate `-m` argument, never through a shell. Backticks,
`$()`, quotes and lines starting with `#` arrive literally.

Examples:

```text
feat(frontend): add user authentication
fix(backend): resolve token validation error
docs(docs): update installation guide
chore(package): update dependencies
refactor(shared): simplify date utilities
```

## 8. Shell integration

A Git alias cannot override Git's built-in commands, so the integration is a shell function
named `git`. It passes the command to the CLI only when **all** of these hold:

1. The arguments are exactly `add .`, `commit` or `push`. Anything else goes to native Git,
   for example `git add -p`, `git commit --amend`, `git push origin main` or
   `git -C dir add .`.
2. stdin and stdout are terminals. Scripts, pipes, IDEs and CI always get native Git.
3. The current directory is inside a work tree.
4. `GIT_WORKFLOW_MODE` is not `off`. (The `configured` mode and the modes in the
   configuration files are applied by the CLI, which then runs the same native command.)
5. The call does not come from a Git process that this tool started.

### Recursion prevention

- The function calls native Git as `command git`, which skips functions and aliases.
- The CLI runs Git by its absolute path and marks every child process with
  `GIT_WORKFLOW_ACTIVE=1`. A hook that runs `git commit` therefore gets native Git.
- The CLI refuses to run `add`, `commit` or `push` when that marker is set.

### Bypassing the integration

| Goal                                   | Command                               |
| -------------------------------------- | ------------------------------------- |
| Run native Git once                    | `command git add .`                   |
| Run native Git once (alternative)      | `GIT_WORKFLOW_MODE=off git add .`     |
| Turn it off for the current shell      | `export GIT_WORKFLOW_MODE=off`        |
| Turn it off for one repository         | `[workflow] mode = off` in its file   |

A leading backslash (`\git`) skips aliases only, **not** functions.

## 9. Security

### Git is never run through a shell

- Git runs through `spawn` with an argument array. User input never ends up in a command
  string.
- File paths go to Git as literal pathspecs over stdin (`--pathspec-from-file`,
  NUL-separated). File names cannot be read as options or pathspec magic.

### Only a trusted Git binary is run

- Git is resolved to an absolute path.
- Relative `PATH` entries such as `.` are skipped, so a `git` file inside a cloned
  repository is never run.

### Your configuration is not changed

- The tool never writes Git config: no identity, no signing keys, no `core.hooksPath`,
  nothing global.
- It installs no Git hooks. Repository hooks (including a custom `core.hooksPath`) and
  commit signing are run by Git as usual.
- Nothing is written into any repository or its `.git` directory.
- The shell startup file is changed only by `install.sh` and `uninstall.sh`. Both show the
  change, ask first, and make a backup.

### History is never rewritten

- The tool never runs reset, stash, or a checkout of files.
- It never uses `--force`, `--force-with-lease`, `--no-verify` or `--amend`.
- Hooks and signing are left to Git.

### Configuration files are treated as data

- They are parsed by `git config --file` with includes disabled, then validated. Nothing in
  them is executed.
- Paths that leave the repository or use pathspec magic are rejected.

### The state file

- It lives in `~/.git-workflow/state/<id>.json`, where `<id>` hashes the repository's Git
  directory and worktree root. It is written atomically with mode `0600`; files untouched
  for 30 days are removed.
- It is bound to the repository, worktree, branch, HEAD and age.
- It affects warnings only. A corrupt or foreign state file is ignored, and the reason is
  shown.

### Secrets are kept out of the output

- Credentials in remote URLs (`https://user:token@…`) are removed before anything is
  displayed.
- `GIT_TERMINAL_PROMPT=0` is set only for read-only queries.

### Tests never touch your environment

Tests run only in temporary repositories, with an isolated `HOME` and `GIT_CONFIG_GLOBAL`
and with every `GIT_*` variable removed.

## 10. Troubleshooting

Every expected failure says what happened and what to do next (`→ …`). Cancelling always
leaves the index, HEAD and the working tree unchanged.

| Symptom                                   | Fix                                                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `git add .` runs native Git               | Run `git-workflow doctor`. It shows the mode and which file, if any, matches the repository. |
| "More than one repository configuration matches" | Two files match at the same level. Make one more specific (`match = path:...`) or delete one. |
| "Could not read …conf: bad config line N" | Fix the Git config syntax on that line. |
| `type git` reports an alias               | Remove `alias git=...`. Aliases take precedence over functions.                                                                                  |
| `requires Node.js 26 or newer`            | Run `nvm install 26`, or set `GIT_WORKFLOW_NODE`.                                                                                                |
| `Cannot find package '@inquirer/prompts'` | Run `~/.git-workflow/install.sh --no-shell` again.                                                                                               |
| "Previous selection not used: …"          | The branch, HEAD or age changed after `git add .`. Only the warning is affected; the scope still comes from the index.                           |
| Push reports "diverged"                   | Run `git pull --rebase` (or `git pull`), then `git push`.                                                                                        |
| "Git cannot tell where git push would send …" | The upstream branch has another name and `push.default` is `simple` (or `nothing`); native `git push` refuses too. Use `command git push -u <remote> HEAD`, or `git config push.default upstream` to push to the upstream branch. |
| Signing failed                            | Check `gpg.program`, `gpg.format` and `user.signingkey`. `git-workflow doctor` shows the signing setup.                                          |
| `index.lock` exists                       | Another Git process is running. Remove the lock only if no other process is.                                                                     |

## 11. Uninstallation

```bash
~/.git-workflow/uninstall.sh                  # removes the startup-file block (asks, backs up)
~/.git-workflow/uninstall.sh --remove-files   # also deletes the program files
unset -f git git-workflow                     # or open a new terminal
```

- Only the marked block is removed. The file is rewritten in place, so symlinks from
  dotfile managers and the file's permissions survive.
- `--remove-files` deletes only the program files and **keeps** `config/` and `state/`.
  Delete `~/.git-workflow` yourself when you no longer need them.
- No repository needs cleaning: nothing was ever written into one.

## 12. Known limitations

- **Scope of interception.** Only the exact forms `git add .`, `git commit` and `git push`
  are intercepted, and only in interactive Zsh or Bash.
- **Other environments.** fish, PowerShell, scripts, IDEs and GUI clients use native Git.
  Windows is not supported.
- **Aliases win.** An existing `alias git=...` (for example from `hub`) overrides the
  function. The installer and `doctor` report it.
- **One scope per commit.** Mixed changes lead to a question, never a guess.
- **Counts can be stale.** Ahead/behind counts come from the last fetch, because the tool
  never fetches.
- **English-only failure messages.** Push failures are classified from Git's English
  messages. With another locale you get a generic message along with Git's own output.
- **Commit body input.** A multi-line body opens `$VISUAL` or `$EDITOR` (`vim` when neither
  is set). Git's `core.editor` is not used. The inline alternative takes a single paragraph.
- **Submodules.** A submodule whose only change is dirty content inside it cannot be staged
  from the parent repository, so it is not offered.
- **Partial commits and hooks.** If a hook changes a file that you also re-staged in
  another terminal while the commit was running, your staged version is kept; the hook's
  version is only in the commit.
- **Isolated staging areas.**
  - One component per commit; to combine components, commit them one after another.
  - Native `git status`, `git diff --staged`, `git restore --staged` and IDE commit dialogs
    see only Git's shared index, not the component areas (use `git-workflow staged`).
  - `git gc` does not know the area index files. Content staged only there and older than
    `gc.pruneExpire` (two weeks by default) can be pruned; git-workflow detects this and
    asks you to re-stage, but cannot bring the content back.
  - A rename between two components (e.g. `front/a` → `back/a`) is two changes: the
    deletion is staged and committed with `front`, the addition with `back`.
  - Another program committing at the very moment a component commit runs: Git has no
    "expected parent" check for `git commit`. git-workflow detects it afterwards and warns.
  - In such repositories every interactive `git add <paths>` starts Node.js (about 0.1 s).
    When Node.js 26 cannot be started, `git add <paths>` runs native Git (into Git's
    shared index) instead of failing in every repository.
  - Hooks run on the commit being created. A hook that formats and `git add`s files of
    other components (a whole-repository formatter) puts them into that commit;
    git-workflow names those files after the commit. Hooks that hide unstaged changes
    (`pre-commit`, `lint-staged`) briefly hide other components' working changes and
    restore them, as they do for any partial commit.
  - Renaming or removing a component in the configuration keeps its stored area under the
    old name (listed by `git-workflow staged`); commit or unstage it there.
  - Sparse checkouts work: files outside the sparse cone are never staged as deletions.
- **Component push.** Detection uses the last fetch; run `git fetch` first when others
  push often. Pushing a component publishes every unpushed commit before it, including
  merges from `git pull` (named as "merge commit").
- **Not intercepted:** `git -C <dir> ...`, `git --no-pager commit`, Git aliases such as
  `git ci`, and `git commit -m ...` (always native).
- **Other Git clients.** IDE commit dialogs and native `git commit -- <paths>` commit the
  working-tree content of those paths, not their staged content. Use `git commit` (the
  workflow) or `git-workflow commit --path` to commit exactly what is staged.

## 13. Architecture

```text
bin/git-workflow.js          Node version check, signal handling, exit code
src/index.js                 main(): runs the Application
src/cli/                     application.js (Application: builds each command's context,
                             shell fallbacks, error reporting), command.js (Command base
                             class, Needs, CommandRegistry), commands.js (the registry),
                             arguments.js (parseArgs, usage)
src/commands/                one Command class each: add, commit, push, init, status,
                             config, doctor, staging (stage/unstage/staged);
                             repo/ (RepoCommand, one class per subcommand, Registrations,
                             RegistrationEditor)
src/staging/                 StagingStore (per-component index files, HEAD sync, commit),
                             StagingDirectory, StagingLock, StagingRelocation,
                             ComponentRouter (which component a file belongs to)
src/workflow/                pure logic: area-detector, scope-resolver,
                             commit-suggester, commit-builder, push-plan;
                             selection (resolves --area/--path selections)
src/git/                     GitClient (spawn, no shell, absolute binary), Repository,
                             GitIndex, IndexEntries, CommitService, RemoteService,
                             status (porcelain v2 -z parsers)
src/config/                  WorkflowServices (home, registry, loader for one run),
                             WorkflowHome (paths), ConfigFile, ConfigLoader,
                             RepositoryRegistry (identity + matching), LayoutDetector,
                             format (git-config syntax), schema (validation)
src/state/                   SelectionStore (per-worktree selection in
                             ~/.git-workflow/state), validator
src/prompts/                 all terminal UI: InteractiveUi and NonInteractiveUi (ui.js)
src/utils/                   box drawing, logger, errors, paths/pathspecs, signals
shell/                       git-workflow.zsh / .bash
templates/                   global.config, repository.conf.example
install.sh, uninstall.sh     global installation and removal
```

How the layers depend on each other:

- Each command is a `Command` subclass. It declares what it needs (`Needs.NOTHING`,
  `REGISTRY`, `REPOSITORY` or `CONFIGURATION`) and whether it changes the repository.
  The `Application` checks this and passes a context
  `{ cwd, env, logger, services, ui, repo, config, ... }`. To add a command, write the
  class and register it in `src/cli/commands.js`.
- Only `src/git/` runs Git.
- Only `src/prompts/` talks to the terminal. Tests pass any object with the same methods.
- `src/workflow/` does no I/O and is unit-tested.

## 14. Development and tests

```bash
cd ~/.git-workflow
npm install              # adds the test dependency (vitest)
npm test                 # vitest: tests/unit and tests/integration
./install.sh --no-shell  # afterwards: back to runtime dependencies only
```

**Unit tests** live in `tests/unit` and cover:

- message building
- type suggestions and scope resolution
- configuration validation and pathspecs
- the NUL-delimited parsers
- push failure classification
- startup-file inspection

**Integration tests** live in `tests/integration`. They create temporary repositories and
bare remotes, and every repository path contains spaces and non-ASCII characters. They
cover:

- `add`, `commit`, `push` and the saved state
- repository detection: nested directories, worktrees, bare repositories, missing Git
- the `init`, `status`, `config` and `doctor` commands
- the shell functions, in real Bash and Zsh, including existing aliases and functions
- repository identification: same directory names, remotes, root commits, worktrees,
  precedence and ambiguity
- global and repository settings, modes, hooks with `core.hooksPath`
- `install.sh` / `uninstall.sh` in a temporary `HOME`: fresh install, update, replacing an
  older block, `--remove-files`
- that a full add → commit → push leaves no files in the repository or its `.git`
- an end-to-end run that types into the real UI through a pseudo-terminal
  (`tests/fixtures/pty-driver.py`, skipped when `python3` is missing)

The tests never touch your repository, your Git configuration or your startup files.
