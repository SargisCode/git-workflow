# Prism

> Prism was called **git-workflow** before. The settings folder (`~/.git-workflow`), the app-data
> folder, the Linux package (`git-workflow-desktop`), the releases repository and the published
> installer names keep the old name, so existing data and in-app updates carry on working.

A desktop workspace for developers: projects, processes, terminals, Docker and
development environments in one window, next to a Git client that understands the components of your repositories and the
applications they make up.

- **Stage and commit by component.** Files are grouped by project area (frontend,
  backend, docs…), and each commit takes one component with a
  [Conventional Commit](https://www.conventionalcommits.org/) message whose type and
  scope are suggested.
- **Push by component.** See every unpushed commit with its components, and push one
  component (with the commits it depends on) or everything.
- **Everyday Git around it:** fetch and pull, branches, history with diffs, and stashes.
- **Groups.** Collect the repositories of one application (for example a web client, an
  API and an admin panel) and see them together on one dashboard.
- **Developer Workspace.** Register projects, run and watch their commands, open
  terminals, manage Docker and Compose, and start whole environments in the right order.
  See [docs/developer-workspace.md](docs/developer-workspace.md).
- **A signed-in start.** The app opens to a sign-in screen and then to Home (or
  the page you choose in Settings); the Git page shows all your groups and repositories, and
  no repository has to be opened first. A linked GitHub
  account lets fetch, pull and push sign in without prompts.

**Nothing changes in your repositories unless you ask.** The app's own configuration and
saved state are in `~/.git-workflow/`. It changes a repository's files, Git configuration
or hooks only through an action you choose and confirm, one action at a time, and never
on its own. The app never skips hooks (`--no-verify`), and it only resets, amends, rebases or force-pushes
(with `--force-with-lease`) when you choose that command and confirm it. When Git's state
is ambiguous it asks; it never guesses.

## Contents

1. [Requirements](#1-requirements)
2. [Running the app](#2-running-the-app)
3. [Account and sign-in](#3-account-and-sign-in)
4. [Using the app](#4-using-the-app)
5. [Groups](#5-groups)
6. [Configuration](#6-configuration)
7. [Conventional Commits](#7-conventional-commits)
8. [Security](#8-security)
9. [Known limitations](#9-known-limitations)
10. [Upgrading from the command-line version](#10-upgrading-from-the-command-line-version)
11. [Architecture](#11-architecture)
12. [Development and tests](#12-development-and-tests)

## 1. Requirements

- macOS, Linux or Windows (see [Platform support](#platform-support) for what is verified
  on each)
- Git 2.31 or newer
- Docker with Compose, only for the Docker features
- Node.js 24 or newer and npm, to install and start the app (Electron brings its own
  runtime)

## 2. Running the app

```bash
cd ~/.git-workflow/desktop
npm install                                   # once: downloads Electron
npm start                                     # opens the sign-in screen, then Home
npm start -- --repo=/path/to/repository       # opens a repository directly
```

From the repository root, `npm run desktop` does the same once `desktop/` is installed.

### Installing it as a normal app

Ready-made installers for macOS, Windows and Linux are on the
[releases page](https://github.com/Smart-Git-Workflow/git-workflow-releases/releases/latest).
Installed copies tell you when a new version is out and can update themselves (see
**Updates** in [Using the app](#4-using-the-app)). To build an installer yourself:

To open Prism from Launchpad, the Start menu or the applications list like any other
program, build an installer once and install it. The installed app includes Electron, so
it doesn't need Node, npm or this folder. Build each installer on its own system:

```bash
cd ~/.git-workflow/desktop
npm install
npm run dist:mac      # macOS:   dist/Prism-<version>.dmg
npm run dist:linux    # Linux:   dist/Prism-<version>.AppImage and dist/git-workflow-desktop_<version>_amd64.deb
npm run dist:win      # Windows: dist/Prism Setup <version>.exe
```

- **macOS:** open the `.dmg` and drag **Prism** to Applications. The app is not
  signed with an Apple Developer ID, so the first time macOS says it "could not verify"
  the app. Click **Done**, open **System Settings → Privacy & Security**, click
  **Open Anyway** next to the Prism message, confirm with your password and click
  **Open Anyway** again. Or run `xattr -dr com.apple.quarantine /Applications/Prism.app`
  once in Terminal. After that it opens normally, and later versions install through the
  app's own update notification without this warning.
- **Ubuntu / Debian:** `sudo apt install ./dist/git-workflow-desktop_<version>_amd64.deb`
  adds it to the applications menu. Remove it with `sudo apt remove git-workflow-desktop`.
  Alternatively, `chmod +x` the `.AppImage` and run it directly; it needs no installation.
- **Windows:** run the setup `.exe`. It adds Start-menu and desktop shortcuts and an
  uninstaller. Windows SmartScreen may warn about an unknown publisher: choose
  **More info → Run anyway**.

The installed app keeps its accounts, repositories and groups in the same place as
`npm start` (`~/.git-workflow` plus the system's app-data folder), so both see the same
data. After pulling a new version, run the `dist` command again and reinstall.
`npm run pack` builds the app folder without an installer, which is quicker for trying out
a build. `npm run icon` re-renders `build/icon.png` from `build/icon.svg`.

**The Git page** (⌘0, or **Git** in the sidebar):

- every group with a bar of its repositories' states
- a **Needs attention** list across all repositories: merges or rebases in progress,
  conflicts, commits to push or pull, missing folders
- recently opened and registered repositories, and registered projects that use Git, with
  their branch, changes and state

**Open repository…** (⌘O) accepts any folder inside a Git working tree; the Git page stays one
click away in the sidebar. An open repository has its own tabs: **Overview** (branch, working
tree, incoming and outgoing commits, latest commit, remotes), **Changes**, **History**,
**Branches**, **Remotes**, **Stashes** and **Tags**.

**Removing a repository.** **Remove from Prism…** (the trash button on a row of
the Git page, the repository menu, or Repository → Remove from Prism…) lets you choose what
the app forgets: the recent-list entry, the registration (its components and settings in
`~/.git-workflow`), and its group memberships. A repository whose folder was deleted can
be removed the same way. The folder, its files and its Git history are never touched.

## 3. Account and sign-in

The first start asks you to create a local account: a username and a password of at least
10 characters (not your username, not one repeated character). After that, every start
and every unlock asks for it.

- **The password is never stored.** Only a salted scrypt hash (N=2¹⁶, r=8, p=1, 64-byte
  key, 16-byte random salt) is kept in `account.json` in the app's data folder
  (`~/Library/Application Support/git-workflow` on macOS), written with mode `0600`.
  Comparison is constant-time, and a wrong username costs the same as a wrong password.
- **Repeated failures pause sign-in.** After 5 wrong attempts sign-in is paused for 30
  seconds, doubling with each further failure up to 15 minutes. The count is saved, so
  restarting the app does not reset it.
- **Automatic lock.** The app locks after 5, 15 (default), 30 or 60 minutes without
  keyboard or mouse activity, when the computer sleeps, when the screen locks, and on
  **Lock** (⌘L). Locking clears the window and stops Git from using the GitHub token.
- **Touch ID** (macOS) can unlock the app once you turn it on in **Account settings**
  (in the account menu at the top right), confirmed with your password.
- **Changing the password** needs the current one.
- **Forgot your password?** It cannot be recovered. **Reset account** on the sign-in
  screen deletes the account and the GitHub token; groups, registrations and
  repositories are kept, and you create a new account.

While the app is locked, the main process refuses every request except sign-in, so the
page cannot read repositories, groups or settings even if its code were changed.

### Linking GitHub

In **Account settings → GitHub**, link a GitHub account with GitHub's device flow:

1. Create an OAuth app on GitHub (Settings → Developer settings → OAuth Apps), check
   **Enable Device Flow**, and paste its client ID into the app. No client secret is used.
2. Click **Link GitHub account**, then **Copy code and open GitHub**, and approve the
   code on `github.com/login/device`.

The token (scopes `repo read:user`) is encrypted with the operating system's keychain
(Electron `safeStorage`) and never shown or written in plain text to the configuration.
While the app is unlocked, Git gets it through a credential helper that answers only for
`https://github.com` remotes; it is not placed in environment variables. **Unlink**
deletes it from this computer (revoke it on GitHub under Settings → Applications too).

## 4. Using the app

| View         | What you can do                                                             |
| ------------ | --------------------------------------------------------------------------- |
| **Changes** (⌘1) | Unstaged and staged files with their components, and the diff of the selected file. Stage or unstage one file (double-click) or all. Compose and create the commit. |
| **History** (⌘2) | The commits of the current branch with their refs, changed files and diffs. |
| **Branches** (⌘3) | A top-down tree diagram of local branches, each drawn under the branch it was created from and colored by type (main, stable such as `develop`, `feature/`, `release/`, `hotfix/` or `fix/`, other), with zoom, fit and a one-line color key under it. Folders mode groups them by name instead. Remote branches get the same tree per remote: a remote branch sits under the remote branch its local namesake was created from, or, without that record, the one its history grew from. Click a branch for its details; create, switch, rename and delete branches; check out remote ones as tracking branches. |
| **Stashes** (⌘4) | Stash changes (optionally with new files), then apply, pop or drop them. |

The toolbar shows the current branch (click to switch or create one), **Fetch** (⇧⌘F),
**Pull** (⇧⌘P; fast-forward only by default, or rebase or merge from its menu) and
**Push** (⌘P) with the number of commits to push or pull.

**Committing.** Pick the component when the staged changes belong to several, the type
(the suggestion is preselected and explained) and optionally a scope. Write the summary
while the header and its length update live. Body, footer and breaking change are
optional. Only the chosen component's staged changes are committed; the others stay
staged. ⌘↵ in the summary commits.

**Creating branches.** Start a new branch from any local or remote branch:

- **New branch** in the Branches toolbar, or the branch menu in the title bar
- the **+** on a branch box (shown on hover), or right-click a box and choose **New branch from here…**
- the **+** on a row in Folders mode, or **New branch from here** in a branch's details

The dialog lists local and remote branches with a filter and shows the commit the branch will
start at. It checks the name as you type and switches to the new branch unless you untick
**Switch to the new branch**. Uncommitted changes come along, and the dialog says so.

From a remote branch, the name is filled in with the remote branch's name when no local branch
has it. **Track** is ticked only when the names match. So a branch like `hotfix/login` made from
`origin/release/2.0` gets no upstream, and a later push can't land on `release/2.0` by mistake.

**More Git commands.** Everyday Git operations are available without the terminal. Each one
asks for confirmation and explains what will happen.

| Where | Commands |
|---|---|
| Changes | **Discard** a file or **Discard all** unstaged changes. Staged changes are kept, and new files go to the Trash. **Amend last commit** loads the last message into the form. The ← button undoes the last commit and keeps its changes staged. |
| Diffs | Every diff (Changes, History, Stashes, Restore) can be shown **unified** or **side by side**, and can **ignore whitespace** (`git diff -w`); both choices are remembered. Changed words inside a line are highlighted. Renamed and copied files show how similar they are. Binary files show their size before and after, and images (PNG, JPEG, GIF, WebP, BMP, ICO, AVIF, SVG up to 5 MB) are previewed before and after. |
| Partial staging | In the Changes diff, each hunk has **Stage hunk** and **Discard hunk** (or **Unstage hunk** for staged changes). Click changed lines to pick them (Shift-click picks a range), then **Stage lines**, **Unstage lines** or **Discard lines**. Discarding asks first and cannot be undone. Just before applying, the file is compared with the diff you saw; if it changed, nothing is applied. Not available for new, deleted, moved or binary files, conflicts, with **Ignore whitespace** on, or with isolated staging; the diff says why. |
| Bisect | **Repository → Bisect…**, or **Bisect from here…** on a commit in History. Pick a bad commit and an older good one, then mark each commit Git checks out as **Good**, **Bad** or **Skip** until the first bad commit is found. The dialog shows roughly how many steps are left. **End bisect** returns to where you started. Starting needs no uncommitted changes, and a mark is refused if the checked-out commit changed since it was shown. Running a test command automatically (`git bisect run`) is not offered. |
| Edit history | **Edit history from here…** on a commit in History lists the later commits on the branch, oldest first. Reorder them with the arrows and choose **Keep**, **Reword**, **Squash into previous**, **Fixup into previous** or **Drop** for each. The new history is built inside Git's object store (`git merge-tree` and `git commit-tree`, no shell and no editor), keeping each commit's author and date; your branch and files change only after every commit has been replayed, so a conflict in the new order changes nothing. A backup branch keeps the old history unless you untick it. It warns when pushed commits are rewritten, and refuses with uncommitted changes, on a detached HEAD, during a merge, rebase or bisect, and across merge commits. Needs Git 2.40 or newer. |
| File history | **History** in a file's diff header in Changes, or **File history** on a selected file in History, lists every commit that changed that file, following renames, and shows each commit's change to it. Read-only. |
| Blame | **Blame** shows each line of a file, in your working tree or at any commit, with the commit, author and date that last changed it. Click a commit to open it in History, see the file's history, or **Blame before this change** to step back through older versions. Options ignore whitespace-only changes and credit moved or copied lines to where they were first written. Binary files and files over 4 MB are refused; only the first 20,000 lines are shown. Read-only. |
| Compare | **Repository → Compare…**, or **Compare…** on a commit in History, compares two branches, tags or commits: either every difference, or only the changes made on one since it split from the other. Optionally limit it to a folder or file. Shows how many commits each side has that the other lacks, the changed files and each file's diff. Read-only. |
| Secret check | Before each commit, the lines being committed are checked for things that look like secrets: private keys, AWS, GitHub, GitLab, Slack, Stripe, Google, Anthropic, OpenAI and npm keys or tokens, JSON Web Tokens, passwords in URLs and hard-coded passwords, plus files such as `.env`, `id_rsa` or `*.pem`. Placeholders like `${DB_PASSWORD}` or `<your-api-key>` are ignored. If something is found, a warning lists each file and line with the value masked, and you choose **Go back and fix** or **Commit anyway**; nothing is changed for you. The check reads only what you are about to commit, never sends it anywhere, and is a pattern match, so it can miss secrets or flag harmless text. |
| Preview before risky actions | Before a hard reset, discarding changes, deleting a local or remote branch, dropping a stash, force pushing or aborting a merge or rebase, the confirmation lists exactly what is affected: the commits that leave the branch or the remote (marked when already pushed), the files whose changes are lost for good, new files that go to the Trash, and how anything can be recovered. The Reset dialog also lists the commits leaving the branch for every mode. Nothing happens until you confirm. |
| Recovery Center | **Repository → Recovery Center…** lists what Git still has that is no longer on a branch: backup branches kept by Edit history, stashes that were dropped or popped, and commits left on no branch by a reset, undo, deleted branch or rebase (only the newest commit of each lost line). Restoring never resets or overwrites anything: a lost commit becomes a new recovery branch, and a dropped stash goes back into the stash list without touching your files. Backup branches can be opened or deleted (with the deletion preview). Git removes unreachable objects after a while, so recover what you need soon. |
| Commit signing | **Repository → Commit Signing…** shows how signing is set up and where each setting comes from (this repository or all your repositories). It sets up SSH, GPG (OpenPGP) or X.509 signing for this repository only, offering the public keys in `~/.ssh` and the secret keys in your GPG keyring, and can sign every new commit and annotated tag. The exact Git config changes are shown for confirmation before saving; your key itself is never read or copied. History shows a badge on signed commits: Signed (verified), expired, revoked, bad, or signed with a key not known here. SSH signatures can only be verified when `gpg.ssh.allowedSignersFile` is set. |
| Commit notes | Each commit in History has a **Note** card to add, edit or remove a note, such as a review result or a ticket, without changing the commit or its ID. Notes live under `refs/notes/commits` and are not pushed unless you push that ref. |
| Export archive | **Repository → Export Archive…**, or **Export archive…** on a commit in History, saves the committed files of a branch, tag or commit as ZIP, tar.gz or tar, optionally inside a top folder, to a place you choose outside the repository. History, uncommitted changes and ignored files are not included. |
| Git settings | **Repository → Git Settings…** lists every Git setting in effect with its scope (this repository, this worktree, all your repositories, system) and the file it comes from. Settings can be added, edited and removed in the repository, worktree (when `extensions.worktreeConfig` is on) and user scopes; a setting with several values is changed one value at a time. Every change names the scope and file and asks for confirmation. System settings are shown read only, because changing them needs administrator rights. Needs Git 2.30 or later for multi-valued settings. |
| .gitignore and .gitattributes | **Repository → Edit .gitignore…** and **Edit .gitattributes…** open the file at the top of the repository in an editor with syntax highlighting, common lines to add, and an explanation of ignore patterns. While you type, the .gitignore editor previews which untracked files the rules would ignore and which tracked files match but stay tracked: Prism never untracks files. The .gitattributes editor checks each line as you type and refuses to save invalid lines. **Check a file** shows whether a path is tracked, which rule ignores it, and its attributes. Saving shows how many lines change and asks for confirmation; if the file changed on disk in the meantime, nothing is overwritten. |
| Hooks | **Repository → Hooks…** lists the hooks folder (including one set by `core.hooksPath`), and for each hook whether it exists, is turned on, is executable and will actually be run by Git. Hooks can be created (from Git's sample when there is one), edited, turned off and on again by renaming to `<name>.disabled` (nothing is deleted), and made executable on macOS and Linux. Every change is confirmed. Prism never runs a hook itself. Hooks in a folder outside the repository, links and binary files are shown but cannot be changed here. On Windows, Git for Windows runs any hook file that exists, so there is no executable flag to change. |
| Submodules | **Repository → Submodules…** lists the submodules, nested ones included, with their state (up to date, not initialized, at a different commit, conflict), recorded commit, address, followed branch and uncommitted changes. You can add a submodule, initialize and update (recursively), synchronize addresses from `.gitmodules`, deinitialize, and remove one safely: deinitializing and removing are confirmed and refused while the submodule has uncommitted changes, and removing keeps its Git data under `.git/modules`. Nested submodules are managed from inside their parent submodule. Git blocks local-folder submodule addresses unless `protocol.file.allow` allows them. |
| Git LFS | **Repository → Git LFS…** shows whether Git LFS is installed and set up for the repository, the tracked patterns and where they come from, the files in the current commit that are stored in LFS (kept apart from normal Git objects, with whether each is downloaded) and the size of the local LFS storage. Track and stop tracking patterns, set LFS up for the repository, and download, check out or upload LFS files, each after confirmation where it changes something. Without Git LFS installed, the screen says so and changes nothing. Tested on CI where Git LFS is installed; on machines without it only the "not installed" path is tested. |
| Diagnostics | **Repository → Diagnostics…** shows the size of `.git`, loose and packed objects, garbage files and references, plus branches whose remote branch is gone. On request it checks integrity with `git fsck` (problems, plus unreachable objects that can still be recovered) and finds remote-tracking branches deleted on the remote. Cleanups (`git remote prune`, `git gc`) only run when you choose them and confirm. |
| Back up and restore | **Repository → Back Up or Restore…** saves a full copy of the repository folder (working files, uncommitted changes, stashes, settings, hooks) or a bare mirror of every reference (`git clone --mirror`) into a new dated folder outside the repository, then verifies it with `git fsck` and compares branches and tags. Restoring checks the backup first, refuses a damaged one, and only restores into a new or empty folder, so nothing is overwritten. |
| Automation | **Repository → Automation…** keeps, per repository, **commands**, **checks** and **workflows**, plus commit **templates** shared by all repositories, in `~/.git-workflow/config/automation.json`. A **command** is a program with its arguments (`npm test`, `./scripts/lint.sh`), run in the repository or a folder inside it, with a time limit. It runs **without a shell** by default, so `;`, `|`, `&&` and `$( )` are passed on literally and cannot start other programs. Running through the shell must be turned on for each command, with a warning about the risk; shell commands are marked in red. Running a command is confirmed and shows its exit code and output. **Checks** run in Prism before a commit or a push: protected branches (such as `main` or `release/*`), a file size limit, forbidden text in added lines, or a command that must succeed. Blocking checks stop the commit or push; others warn and let you continue. Git hooks still run as usual. A **workflow** runs steps in order (commands, pre-commit or pre-push checks, fetch, fast-forward pull, and push after the pre-push checks), stops at the first failure unless told to keep going, and shows each step's progress and output; finished steps are not undone. **Templates** fill the commit form (type, scope, summary, description, references); `{branch}` and `{ticket}` (such as `ABC-123` from `feature/ABC-123-login`) are filled in. Git's own `commit.template` is offered too. On Windows, batch files such as `npm` (`npm.cmd`) can only run with the shell turned on. |
| GitHub | The **GitHub** menu works with the GitHub repository of the open repository's remote (the remote the branch tracks, else `origin`), through the GitHub account linked in Account Settings. The token stays in the main process and is only sent to `api.github.com`. **Pull Requests…**: list open, closed or all; view one with its description, CI state, reviews and comments; open a new one from a pushed branch (optionally as a draft); comment; merge (merge, squash or rebase, confirmed, with warnings for failing checks, conflicts or requested changes; only the head you reviewed is merged). **Issues…**: list (optionally only those assigned to you), view with comments, create, comment, close and reopen. **CI Status…**: check runs and statuses of the current commit and the latest GitHub Actions runs of the branch, with a confirmed re-run of failed jobs. **Releases…**: list, and create a release (draft by default) from a tag and a branch or commit, with notes generated by GitHub on request; publishing is confirmed. **Notifications…**: your account's unread or all notifications, opened on github.com or marked read. Text from GitHub is shown as plain text. Pages only open on `https://github.com`. GitLab and Bitbucket remotes are recognized and reported as not supported yet; the provider layer is built so they can be added. |
| Updates | The installed app checks the public [releases repository](https://github.com/Smart-Git-Workflow/git-workflow-releases/releases) about 20 seconds after it starts, then every hour, and again when you switch back to the app or wake the computer if the last check was over 30 minutes ago. When a newer version is out, a system notification and a card in the corner say so, and an **Update** button stays in the toolbar. Clicking any of them shows the version, its release notes and what will happen; **Update now** downloads the installer for your system, checks it against the release's published SHA-256 checksum (a mismatch deletes it and installs nothing), installs it and restarts Prism. On macOS the app replaces itself in its folder (it must be able to write there; an app run from the `.dmg` or a translocated copy asks you to move it to Applications first). On Windows the installer runs silently and opens the new version. An AppImage replaces its own file. A `.deb` cannot be installed without your administrator password, so it is saved to Downloads with the `sudo apt install` command to run. If the connection drops or changes during the download (for example `net::ERR_NETWORK_CHANGED` when Wi-Fi or a VPN reconnects), the download restarts by itself up to three times. If an update still fails, a notification says so right away (click it to try again) and the update is announced again 15 minutes later and at later checks until it succeeds. **Skip this version** stops reminders for that version; **Help → Check for Updates…** checks right away, and **Help → Check for Updates Automatically** turns the checks off. Updating waits while a Git operation or a clone is running. Copies run with `npm start` check but cannot install. |
| History | Pick any branch in the header. A commit can be cherry-picked onto your branch (commits already on it are marked *on current*), reverted, reset to (soft, mixed or hard), branched from or tagged. Right-click a commit for the same menu. |
| Branches | Right-click a branch, or open its details, to **merge it into** your branch, **rebase** your branch onto it, tag it, or **delete it on the remote**. |
| Conflict forecast | After every fetch, the app works out whether merging the default branch (such as `origin/main`), your branch's remote copy, or a teammate's recent branch that changed the same files would conflict with your commits. It uses `git merge-tree`, which changes no files, staging area or branches (it only adds unreferenced objects that Git cleans up later). When something would conflict, a red ⚠ with the number of branches appears next to Fetch. Click it to see each branch, the conflicting files, who last changed them and in which commit, then **Compare…** or **Pull it in now…**. Repositories that would conflict with their default branch are marked on Home and in group overviews. Only committed work is compared; uncommitted changes are not included. Needs Git 2.38 or newer; with older Git it says it is not available rather than guessing. |
| Snapshots of uncommitted work | Git keeps no copy of changes you never committed, so a discard, a hard reset or a crash can lose them for good. **Repository → Snapshots of Uncommitted Work…** turns on snapshots for a repository (asked once, off by default). The app then saves a copy of your changed and new files every 5 minutes while files change, and right before discarding, resetting, cleaning, switching branch, pulling, merging, rebasing, restoring files, applying or popping a stash, or aborting. Each snapshot is a hidden commit under `refs/git-workflow/snapshots` built with a temporary index, so your files, staging area, branches and stash list are not touched. They stay on this computer: a normal push never sends them. Unchanged states are not saved twice, untracked files are included but ignored ones are not, and files over 50 MB are left out (the snapshot says how many). Snapshots are deleted after 7 days by default (1 to 30 can be chosen), and only the newest 200 are kept. The list shows when and why each was taken, its files, and which of them differ from your files now. **Restore** opens the normal Restore dialog for the files that differ, and saves a snapshot of the current state first, so a restore can be undone too. The Recovery Center links here. The setting is stored as `git-workflow.snapshots` in the repository's Git settings. |
| Stacked branches | When one branch builds on another (`feature/step-2` on `feature/step-1` on `main`), mark it as stacked: tick **Stack on …** in New branch, or choose **Stack on…** in a branch's details or menu. The parent is saved in the repository's Git settings (`branch.<name>.gwParent`, plus `gwBase` for the branch the stack starts from), and stacked branches get a *stack* chip in the tree. **Restack…** shows the plan for the whole stack, bottom first: which branches move and onto what, how many commits, which conflicts are likely (predicted with `git merge-tree`), and which need a force push. Then it rebases each branch onto its parent, keeping a backup branch for each (listed in the Recovery Center). If a parent was merged into the base branch, including by squash merge, or deleted, its children move onto the base branch (its latest remote version when that is newer) and are re-stacked there. On a conflict it stops at that branch: resolve it in Changes, continue, then restack again for the rest; branches restacked before it stay restacked, and their backups remain. Restacking needs no uncommitted changes to tracked files and returns to the branch you were on. Afterwards it offers to force-push the branches that were already published (`--force-with-lease`, one branch at a time, refused for any branch someone else pushed to), and, with a linked GitHub account, to change the base branch of open pull requests whose base no longer matches the stack. |
| Prepare release | **Repository → Prepare Release…** reads the commits since the last version tag reachable from your branch (`v1.2.3` or `1.2.3`; pre-release tags are ignored) and suggests the next version from Conventional Commits: a breaking change (`!` or a `BREAKING CHANGE:` footer) means major (minor below 1.0.0), `feat` means minor, `fix` or `perf` means patch, and anything else needs no release. It names the commits that decided it. The release notes are grouped into Breaking changes, Features, Fixes, Performance and Other changes (chore, ci, build, style and test commits are left out), with links to commits, pull requests and the comparison when the remote is on GitHub, and can be edited. You choose what happens; the dialog lists each step before you click **Release**: add the notes to the top of `CHANGELOG.md` (created if missing), set `version` in `package.json`, commit those files as `chore(release): <version>` (other staged changes stay staged; your hooks run), create an annotated tag with the notes, push the branch and the tag, and create a draft GitHub release that you publish on GitHub. In a registered repository you can release one component at a time: only commits touching its paths count, and tags look like `frontend@v1.2.0`. |
| Pull from another branch | **Pull from another branch…** in the Pull button's menu (or **Repository → Pull from Another Branch…**) brings another branch, such as `origin/main`, into the branch you are on. Choose the branch and **Merge** or **Rebase**. A remote branch is fetched from its remote first, so you get its latest commits; a local branch is used as it is. Nothing changes until you click **Pull**. Rebasing a branch you already pushed means publishing it with a force push, and the dialog says so. Conflicts open Changes, as for any merge or rebase. |
| Repository menu | **Tags…** lists, pushes and deletes tags, here or on the remote. **Remotes…** adds, renames, re-points and removes remotes. **Force Push…** uses `--force-with-lease` and is refused if someone pushed since your last fetch. **Undo Last Commit…** |
| Home and File menu | **New repository…** runs `git init` (on `main`) in a folder that isn't under Git yet. |
| Repository menu | **Reflog…** lists where HEAD and each local branch pointed before every checkout, commit, reset, rebase and merge on this computer. Open an entry's commit in History, copy its ID, create a **recovery branch** there (nothing else changes), or **reset** the current branch to it. The reset first lists the commits that leave the branch, marks those already pushed and those no other branch or tag contains, and offers a recovery branch instead. Soft and mixed keep your uncommitted changes; hard is refused while there are any. Entries whose commit Git has already deleted are counted but cannot be restored. |
| Repository menu | **Clean Untracked Files…** lists every untracked file and folder (folders can be expanded to show their files) and moves the ones you tick to the **Trash**, never deleting anything permanently; if the Trash is unavailable or a move fails, it stops and leaves the rest in place. Ignored files (build output, dependencies, logs) are listed only when you ask and each must be ticked. Nested repositories are never offered. If anything changed since the list was shown, nothing is moved. |
| Repository menu | **Worktrees…** lists every worktree of the repository with its branch, and marks the main one, the one you have open, locked ones and ones whose folder is missing. **Open** switches the window to a worktree. **New worktree…** creates one on a new branch, an existing branch (a branch checked out elsewhere is refused) or a detached commit, in a folder next to the repository. **Remove** shows the worktree's uncommitted changes first. A clean worktree can be moved to the Trash or deleted; a dirty one can be stashed first (the changes stay in the stash list), moved to the Trash, or deleted by force after a second confirmation that explains the changes cannot be recovered. The main worktree, the one you have open and locked ones are never removed, and nothing is removed if the worktree changed since it was shown. Its isolated staging areas are discarded with it. **Forget stale…** previews and removes Git's records of worktrees whose folder is gone. |
| History | **Restore files…** (or **Restore this file…** with one file selected) makes files in the working tree, the staging area, or both match the selected commit, without moving the branch. It previews each file's change and diff, lists uncommitted work that would be overwritten, and asks before overwriting it. Restoring into the staging area is unavailable with isolated staging. |

When merge, rebase, cherry-pick or revert stop on conflicts, the app opens Changes, where the
conflict resolver and Continue / Abort take over, just as for pull. A normal Push still never
forces. When the branch and its remote copy have diverged, the Push dialog offers Force push as a
separate, explicit choice.

**Keeping remote branches current.** Branches pushed by others only exist on your side after a
fetch, so the app fetches in the background:

- when a repository opens
- when you open Branches
- when the window gets focus
- every 5 minutes

A background fetch:
- runs with `--prune`, so branches deleted on the remote disappear too
- never stops to ask for a password; SSH runs in batch mode with a timeout
- shows a small note in the Remote branches header instead of an error toast when it fails

Branches that appeared are tagged **new** (until you open them), and a toast names them. The
header shows when the remote was last checked, with **Fetch now** and a **Check automatically**
switch to turn background fetching off.

**Resolving conflicts.** When a pull (or a merge, rebase, cherry-pick or revert) stops with
conflicts, the app:

- goes to Changes and lists the conflicted files first, marked **X**
- shows a banner with **Continue** and **Abort**

Click a file to open the resolver. It has three columns: **Your changes** on the left,
**Result** in the middle, and **Incoming changes** on the right. Only the conflicting lines are
highlighted; unchanged runs are folded.

For each conflict you can:
- **Accept** one side
- take **both**, in either order
- take **neither**
- **edit** the result by hand

**All yours** and **All incoming** settle every conflict at once. **Show the common ancestor**
shows what the lines looked like before either change.

During a rebase, "yours" is your commit being replayed and "incoming" is the branch you rebase
onto, so the sides always mean the same thing.

Other cases:
- Files deleted on one side, and binary files, get a simple choice between the versions (or
  deleting the file).
- **Mark as resolved** writes the file and stages it, and warns if conflict markers are still in
  it.
- When no conflicts are left, **Continue** finishes the merge or rebase without opening an
  editor. A rebase that stops again simply shows the next conflicts.
- **Abort** puts everything back after asking.
- Lines that only one side changed are merged by Git automatically, so they appear in all
  three columns as the merged text.

**Cloning.** *Clone repository…* (⇧⌘O, on Home, or in the repository menu) downloads a repository and opens it. You can enter:

- `https://…`, `ssh://…` or `git@host:owner/repo.git`
- `owner/repo` for GitHub
- a local path

When GitHub is linked, the dialog also lists your GitHub repositories to pick from, and clones private ones over https with the linked account. The folder name is filled in from the address, and the location you choose last is remembered. Progress is shown as Git reports it, and **Stop** cancels.

To keep cloning safe:
- addresses with a user name, password or token in them are refused, as are remote helpers such as `ext::`;
- the target must be new or empty;
- a cancelled or failed clone removes what it left behind;
- SSH runs without prompts, so a missing key fails with an explanation instead of waiting.

**Branch tree and details.** Git does not store a branch's parent, so the tree uses the
best evidence available:

- **Recorded by Git** (solid line): the local reflog's "Created from …" entry. For
  `git switch -c`, the branch you switched from (renames are followed).
- **Inferred from history** (dashed line): when there is no record, for example for
  branches that came from a clone or whose reflog expired (90 days by default), the
  parent is the branch the first commit of its own history grew from.

Clicking a branch opens its details:
- where it was created from, and how that is known
- when and by whom it was created: the reflog identity on this computer, or "not
  recorded"
- the fork point, its commits compared with the parent, and whether it was merged into it
- files and lines changed since the fork
- the first and last commit, the branches created from it
- who committed to it and how often
- its own commits

Remote branches show who tracks them and their commits that are not on the default
branch. Git does not record who created a remote branch, and the app says so instead of
guessing.

**Pushing.** The dialog lists the unpushed commits. When they belong to several
components you can push one of them: it is published together with the earlier commits it
depends on, and later commits stay unpushed. A branch without an upstream is published to
its remote and starts tracking it.

**Registration.** The workflow uses a repository's own components and rules once it is
registered. An unregistered repository shows a banner with a **Register** button, which
writes a registration with components detected from the layout (see
[Configuration](#6-configuration)).

Git cannot ask for input inside the app, so it runs with `GIT_TERMINAL_PROMPT=0`. A fetch,
pull or push that needs a password fails with Git's message instead of waiting: use an SSH
agent or a credential helper.

## 5. Groups

A group collects the repositories that make up one application. Create one with
**New group…** on the Git page or with ⌥⌘N. Add repositories with
**Add repositories…** (several folders at once), with **Add \<repository\>** for the one
that is open, or from the repository menu (**Add to group**). A repository can belong to
several groups.

The group dashboard shows, for every repository:

- its state: clean, changes, out of sync, needs attention (a merge or rebase in
  progress, or conflicts), folder missing, or unreadable
- the current branch, its upstream and the commits to push (↑) or pull (↓)
- staged, modified, new and conflicted files, and the number of stashes
- the last commit, and whether the repository is registered

A summary row counts the repositories in each state. Click a card to open that
repository. The dashboard reads only local state and never fetches, so the ↓ counts are
as of each repository's last fetch.

Groups are stored in `~/.git-workflow/config/groups.json`:

```json
{
  "version": 1,
  "groups": [
    { "name": "Shop", "repositories": ["/Users/you/work/shop-web", "/Users/you/work/shop-api"] }
  ]
}
```

Each repository is stored by the root of its main working tree, so adding a subfolder or a
linked worktree adds the repository itself. Removing a repository from a group, or
deleting a group, never changes the repositories. A damaged file is reported and never
overwritten.

### Finding a repository or group

The search box on the Git page (**⌘F** / **Ctrl+F** on that page, or **View → Find on This Page…**) filters every repository Prism knows about: recent, registered and grouped ones. It matches the repository name, folder path, current branch and the groups it belongs to; with several words, each must match. It also lists groups, by their name or the names of their repositories; when a group's name matches, groups are listed first. **Enter** opens the first match and **Esc** clears the search. It does not scan the disk for repositories it has never seen; open those once with **Open repository**.

Clicking the repository that is already open, on the Git page or in a group, takes you back to it.

### Putting repositories in groups

- **From the Git page:** the →| button on a repository's card adds a repository that is in no group to a group (or a new one), or moves one that is already in a group.
- **From the repository itself:** the group button next to the branch name shows which group the open repository is in. Click it to add it to a group, move it to another group, or create a new group for it.
- **Cloning straight into a group:** **Clone…** on a group's page clones a repository and adds it to that group. The location starts at the folder where most of the group's repositories live.

### Light and dark appearance

Choose **System**, **Light** or **Dark** in the account menu (the round button at the top right) or under **View → Appearance**. **System** follows the operating system's setting. The choice is saved per user in the app's data folder.

### Arranging groups

- **Order of groups:** drag a group along the strip above a group page, or use the move button
  (→|) on the group page: **Move to top**, **Move up**, **Move down**, **Move to bottom**.
  The order is saved in `groups.json`.
- **Moving a repository to another group:** use the move button (→|) on its card in the
  group page and pick a group, or drag the card onto a group in the strip above. **Also add**
  in the menu (or holding ⌥ while dropping) keeps it in the current group as well.
  Dependencies only apply inside one group, so the ones it had in the old group are
  removed; the app lists them and asks first. Moving never touches the repository folder.

### Group operations

**Run…** on a group runs one operation in every repository, one at a time, with a row per
repository showing waiting, running, done, skipped or failed and the reason:

- **Status**: branch, uncommitted changes, commits to push or pull, operations in progress.
- **Fetch**: fetches every remote (repositories without a remote are skipped).
- **Pull**: fast-forwards the current branch to its upstream. Repositories with a merge or
  rebase in progress, a detached HEAD or no upstream are skipped; a diverged branch fails
  with an explanation and is left alone.
- **Push**: pushes the current branch to its upstream. Skipped when there is nothing to
  push or the upstream has commits the branch lacks. **Nothing is ever force-pushed.**
- **Health check**: operation in progress, conflicts, detached HEAD, divergence, and
  `git fsck --connectivity-only`.
- **Compare branch…**: for a branch name and a base (default `main`), whether the branch
  exists in each repository (locally, on `origin`, or as a tag) and how far ahead of and
  behind the base it is.

Pull and push ask for confirmation first. **Group operations are not atomic**: each
repository succeeds or fails on its own, a failure does not stop the others, and
repositories that finished are not rolled back. **Stop after this one** lets the current
repository finish and runs no more. A summary counts done, skipped, failed and not run.

### Dependencies

**Dependencies** records which repositories each one builds on (for example, the web app
depends on the shared library). Group operations then run dependencies first. Dependencies
are only what you enter; nothing is detected automatically. A change that would make a loop
is refused, and a hand-edited file with a loop is reported instead of being run. They are
stored with the group as `"dependencies": [{ "repository": "…", "dependsOn": "…" }]`;
removing a repository from the group removes its dependencies.

### Commits across the group

**Commits** lists recent commits from all repositories in the group, newest first, with
the repository, author and date. Filter by author (name or email, case-insensitive),
by date range, and by branch (repositories without that branch are listed as skipped).
Click a commit to open it in its repository.

## 6. Configuration

Configuration lives only in `~/.git-workflow/config/`. The files use **Git's config
syntax** and are read with `git config --file`. Edit them in any text editor or with
`git config --file <file> …`.

| File                                  | Contains                                              |
| ------------------------------------- | ----------------------------------------------------- |
| `config/global/config`                | Defaults for every repository: types, preferences     |
| `config/repositories/<any-name>.conf` | One repository: match lines, areas, scopes, overrides |
| `config/groups.json`                  | Groups (managed by the app)                           |

The app writes a repository file when you register a repository. To change its
components or settings, edit that file; the app reads it again on the next refresh.
Templates are in `templates/`.

### Repository identification

Each repository file says which repositories it is for with `match` lines. Directory
names alone are never used.

| Match                     | Applies to                                                                 |
| ------------------------- | -------------------------------------------------------------------------- |
| `path:<directory>`        | That repository **and all of its linked worktrees** (what registration writes) |
| `remote:<url>`            | Every clone whose remote points there. SSH, HTTPS and `git@` forms, `.git`, user names, ports and case are ignored. |
| `root-commit:<commit id>` | Every repository containing that root commit (7+ hex digits)               |

The most specific kind wins: `path` over `remote` over `root-commit`. Two files matching
at the same level is an error that names both files; nothing is guessed.

### Example: a repository file

```ini
[repository]
	match = path:~/work/shop

[area "frontend"]
	path = frontend/
	scope = frontend

[area "backend"]
	path = backend/
	scope = api

[area "shared"]
	path = package.json
	path = .github/
	scope = repo

[commit]
	type = feat
	type = fix
	type = deploy: Deployment changes

[staging]
	mode = isolated
```

### Areas

Each area is an `[area "<name>"]` section with one or more `path` lines, an optional
`scope` (default: the area name) and an optional `description`. Paths are relative to the
repository root: a trailing `/` means a directory, and a path containing `*`, `?` or `[`
is a Git glob (`**` crosses directories). Paths may not contain `..`, be absolute, or use
pathspec magic. The names `all` and `cancel` are reserved. Without areas, they are
detected from npm/yarn/pnpm workspaces and the top-level folders.

### Settings

Every setting can be placed in the global file and overridden in a repository file. A
repository's `type` lines replace the global list.

| Setting                  | Default      | Meaning                                                                |
| ------------------------ | ------------ | ---------------------------------------------------------------------- |
| `commit.type`            | 11 types     | Menu order: `type = feat` or `type = wip: Work in progress`            |
| `commit.suggestType`     | `true`       | Suggest a type from the staged files and the branch name               |
| `commit.allowCustomType` | `true`       | Accept types that are not configured                                   |
| `commit.maxHeaderLength` | `100`        | Longest allowed header, including type and scope                       |
| `state.ttlHours`         | `24`         | Ignore a saved staging selection older than this                       |
| `staging.mode`           | `shared`     | `shared` (Git's index) or `isolated` (one staging area per component)  |
| `workflow.mode`          | `configured` | `configured`: use the workflow only in registered repositories; `on`: in every repository; `off`: never |

`GIT_WORKFLOW_MODE` overrides `workflow.mode`, and `GIT_WORKFLOW_HOME` moves
`~/.git-workflow`. Unknown keys and invalid values are all reported at once, with the
file name.

### Isolated staging areas

With `staging.mode = isolated`, every component gets its own staging area. Staging or
committing one component never changes another one's staged changes, and the Changes view
lists each component's area separately. Files outside every component are never routed
silently: give them a component (as `shared` above). When any file cannot be assigned,
nothing is staged.

## 7. Conventional Commits

```text
<type>(<scope>)!: <description>

<body>

BREAKING CHANGE: <text>
<footer>
```

`!` and `BREAKING CHANGE:` appear only for breaking changes; the body and footer are
optional. Each paragraph goes to Git as a separate `-m` argument, never through a shell,
so backticks, `$()`, quotes and lines starting with `#` arrive literally.

## 8. Security

- **Sign-in** is described in [Account and sign-in](#3-account-and-sign-in): scrypt
  hashes, persistent lockout, automatic lock, and a main process that refuses every
  request while locked.
- **The GitHub token** is encrypted by the OS keychain. While unlocked it is written to a
  `0600` file in a private `0700` temporary folder for the credential helper, which only
  answers `https://github.com`; the folder is deleted on lock and on quit. Processes
  running as you (for example a Git hook started by the app) could read it while the app
  is unlocked, as they could read any of your files.
- **The app window** runs with context isolation, the Chromium sandbox and no Node.js in
  the page. The page can call only a fixed list of actions, is served from a private
  `app://` origin with a strict Content Security Policy, cannot navigate elsewhere, and
  every permission request (camera, notifications…) is refused.
- **Update checks** send an anonymous request to `api.github.com` (no account, no token;
  GitHub sees your IP address and the app's user agent). Installers are only downloaded
  from the `Smart-Git-Workflow/git-workflow-releases` release they belong to and are
  installed only if their SHA-256 matches `SHA256SUMS.txt` in the same release. The
  checksum proves the file arrived intact; it does not replace code signing, which the
  installers don't have yet. Turn checks off under **Help**.
- **Git is never run through a shell.** It runs through `spawn` with an argument array,
  and file paths go to Git as literal pathspecs over stdin, so names cannot be read as
  options or pathspec magic.
- **Commands you define run without a shell.** Features that run your own commands (such
  as test or lint checks) take the program and its arguments as a list and start the
  program directly, so quotes, `$()`, `;`, `|` and wildcards reach it literally. The
  program is looked up like Git (absolute paths, `PATH` without relative entries,
  `PATHEXT` on Windows), or is a script inside the repository named by a relative path.
  Running through the system shell is a separate opt-in for each command, labelled as
  such, because the shell interprets everything in it. On Windows, batch files (`.cmd`,
  `.bat`, for example `npm`) can only run with that opt-in. Each command is recorded in
  Activity with its program, exit code and output, and can be cancelled like Git.
- **Only a trusted Git binary is run.** Git is resolved to an absolute path; relative
  `PATH` entries such as `.` are skipped, so a `git` file inside a cloned repository is
  never run.
- **Your configuration is changed only when you ask.** The app writes Git configuration,
  hooks or repository files only from an action you choose and confirm, and never
  silently. Repository hooks and commit signing are run by Git as usual.
- **History is only rewritten when you ask:** reset, amend, undo last commit and rebase
  run only from their own commands, after a confirmation that says when the commits are
  already pushed. A hard reset asks twice. Push never uses `--force`. Force push is a
  separate command that uses `--force-with-lease`, so it is refused if someone pushed
  since your last fetch. `--no-verify` is never used. Discarding moves new files to the
  Trash. Cleaning only moves files to the Trash and never falls back to deleting them.
  Restoring from a commit asks before it overwrites uncommitted work. Stashes are only created, applied or dropped when you ask, and dropping asks first.
- **Configuration files are data.** They are parsed by `git config --file` with includes
  disabled and validated; nothing in them is executed.
- **Secrets stay out of the output.** Credentials in remote URLs are removed before
  anything is displayed.
- **No action runs against a changed repository.** Actions that change a repository
  refuse to start while another Git program holds its lock (`index.lock`, `HEAD.lock`);
  a stale lock is reported, never deleted. Destructive actions (reset, discard, undo,
  force push, deletions, abort) carry the commit the window showed; if HEAD moved in the
  meantime (a terminal, an IDE) the action is refused and the view refreshes.

### Running Git: operations, cancellation and concurrency

Every action runs as an **operation** with an ID, a type, the repository, start and end
times, a status (`running`, `succeeded`, `failed`, `cancelled`, `timed-out`), the exit
code, the Git commands it ran and their output. **View → Activity…** (⇧⌘A) lists the
operations of this session that changed a repository or failed, with their commands and
output and an error category (`conflict`, `dirty`, `auth`, `network`, `busy`, `stale`,
`usage`, `missing-dependency`…).

- **Cancel.** An operation that runs longer than a moment appears above the sidebar
  status with a **Cancel** button. Cancelling stops Git and every process it started
  (hooks, ssh, credential helpers): on macOS and Linux the whole process group gets
  `SIGTERM`, then `SIGKILL` after two seconds; on Windows `taskkill /T /F` ends the tree.
  Operations whose interruption could leave a half-finished state (commit, amend,
  stage, reset, discard, branch and stash changes, continue and abort) cannot be
  cancelled once started. A cancelled merge, rebase, cherry-pick or revert may leave the
  operation in progress: continue or abort it as usual.
- **Progress.** Fetch, pull and clone show the phase and percentage Git reports
  (receiving objects, resolving deltas…) next to the running operation. Progress lines are
  left out of the output kept in Activity.
- **Timeouts.** Background fetches stop after two minutes. Other operations have no time
  limit, because hooks and large repositories can take long; cancel them instead.
- **Concurrency.** Each repository (all of its worktrees together) has a read/write
  lock: views can be read in parallel, while an action that changes the repository runs
  alone and waits for running reads. Different repositories do not wait for each other.
- **Dependencies.** The app checks the Git version (2.31 or newer) and whether Git LFS,
  GnuPG and `ssh-keygen` are available, and names what is missing instead of failing
  with Git's message. Executables are looked up on `PATH` with the platform's separator
  and, on Windows, its `PATHEXT` extensions.

The Developer Workspace has its own rules, described under
[Security](docs/developer-workspace.md#security).

## 9. Known limitations

- **The account protects the app, not the disk.** It keeps other people at this computer
  out of Prism and protects the GitHub token, but repositories and
  `~/.git-workflow` remain ordinary files. Use FileVault or disk encryption for those.
- **One account per user of the computer.**
- **Platform support** is described in [Platform support](#platform-support).
- **No password prompts.** Fetch, pull and push need an SSH agent or a credential helper.
- **No hunk selection.** Files are staged whole; use `git add -p` in a terminal to stage
  parts of a file.
- **Registration settings are edited by hand.** The app registers repositories, but
  components and settings are changed in the repository file.
- **Counts can be stale.** Ahead/behind counts, on the toolbar and on the group
  dashboard, come from the last fetch.
- **One scope per commit.** Mixed changes lead to a choice, never a guess.
- **English-only failure messages.** Push failures are classified from Git's English
  messages; with another locale you get Git's own output.
- **Isolated staging areas.** Other Git tools (`git status`, IDE commit dialogs) see only
  Git's shared index. `git gc` does not know the area index files, so content staged only
  there for longer than `gc.pruneExpire` can be pruned; the app detects this and asks you
  to stage again. A rename between two components is a deletion in one and an addition in
  the other.
- **Component push** publishes every unpushed commit before the chosen one, including
  merge commits.

### Platform support

CI runs the automated tests (unit and integration, including process-tree cancellation)
on Ubuntu, Windows and macOS for every pull request and every push to `main`
(`.github/workflows/ci.yml`). CI tests macOS on GitHub's Intel
runner (`macos-15-intel`), because jobs on GitHub's Apple Silicon runners were often
cancelled before a runner picked them up; on Apple Silicon the same tests are run by
hand before a merge. Only what those tests exercise counts as verified:

| Area | macOS | Linux | Windows |
|---|---|---|---|
| Git services, workflow actions, engine (automated tests) | verified by CI | verified by CI | verified by CI |
| Developer Workspace services (automated tests) | Intel: run by hand, also against a real Docker Engine | run by hand in a Debian container | not verified |
| Developer Workspace in the app (end-to-end tests) | Intel: run by hand | run by hand in a Debian container with a virtual display | not verified |
| Desktop app (window, menus, Trash, Touch ID, installers) | checked by hand | not verified | not verified |

The Linux runs had no desktop session, so the keyring, system notifications, folder
dialogs and Linux packages are not verified there.

On Windows, Git hooks, `ext::` remotes and the GitHub credential helper run through the
`sh` that Git for Windows installs.

Windows differences:

- **File permissions.** Windows has no owner-only file modes, so `account.json`, saved
  selections and the GitHub token file of the credential helper rely on the default
  permissions of your user profile folders instead of mode `0600`.
- **File names.** Windows cannot store names containing `* ? " < > | :` or line breaks,
  so repositories that contain such names cannot be checked out there at all.

## 10. Upgrading from the command-line version

The `git-workflow` command and the shell integration (`git add .`, `git commit` and
`git push` wrappers) have been removed. Your configuration in `~/.git-workflow/config/`
and your registrations keep working in the app.

If an earlier version added a block to your shell startup file, it does nothing now: it
only loads files that no longer exist, so `git` runs natively. Remove it with:

```bash
~/.git-workflow/uninstall.sh
```

It removes only the block between `# >>> git-workflow >>>` and `# <<< git-workflow <<<`,
after showing it, asking, and writing a backup.

## 11. Architecture

```text
desktop/                     Electron app
  main.js                    window, menu, IPC allowlist and sign-in gate, pickers
  auth.js                    AuthController (unlock state, idle/sleep lock, Touch ID,
                             GitHub linking), TokenVault (safeStorage)
  session.js                 DesktopSession: open repository, recent list, groups, Home
  preload.cjs                the page's only bridge: invoke(method, args)
  renderer/                  the page (no frameworks): sign-in, Home, account settings,
                             views for changes, history, branches, stashes and groups
src/app/                     AppWorkspace (read models and actions for one repository),
                             GroupStore (groups.json), GroupOverview, HomeOverview,
                             AccountStore (scrypt, lockout), GitHubDeviceFlow,
                             GitCredentialBridge (credential helper),
                             RepositoryCloner (clone with progress and clean-up)
src/actions/                 workflow actions: add, commit, push, stage, unstage, repo
                             (register, update, unregister); WorkflowRunner builds each
                             action's context; NonInteractiveUi answers its questions
src/staging/                 StagingStore (per-component index files), ComponentRouter,
                             StagingLock, StagingRelocation
src/workflow/                pure logic: area detection, scope resolution, type
                             suggestion, commit building, push planning
src/engine/                  ExecutionEngine (per-repository read/write locks, external
                             lock and stale-state guards), OperationManager (operation
                             lifecycle, history, cancellation, timeouts), error
                             classification, GitCapabilities (version, LFS, GnuPG, SSH),
                             process-tree termination
src/git/                     GitClient (spawn, no shell, absolute binary; cancellation,
                             timeouts and command recording via the current operation),
                             Repository,
                             GitIndex, CommitService, RemoteService, BranchService,
                             BranchLineage (branch tree and details),
                             HistoryService, StashService, SyncService,
                             ConflictResolver (conflicted files, resolve, continue, abort)
src/config/                  WorkflowServices, WorkflowHome, ConfigLoader,
                             RepositoryRegistry, LayoutDetector, format, schema
src/state/                   SelectionStore (saved staging selections), validator
src/utils/                   logger, errors, paths and pathspecs
templates/                   global.config, repository.conf.example
uninstall.sh                 removes the shell block of earlier versions
```

The Developer Workspace (`src/workspace/`) is separate from the Git modules and described
in [its own architecture section](docs/developer-workspace.md#architecture).

- Each workflow action is an `Action` subclass that declares what it needs
  (`Needs.REGISTRY`, `REPOSITORY` or `CONFIGURATION`). `WorkflowRunner.run(id, options)`
  loads the repository and its configuration, checks the registration, and returns an
  exit code; messages go to the logger it was given.
- Only `src/git/` runs Git. `src/workflow/` does no I/O and is unit-tested.
- `DesktopSession.call` runs every repository action through `ExecutionEngine.run`, with
  the mode declared in `WORKSPACE_MODES` (`read`, `write` or `destructive`). The
  operation is kept in an `AsyncLocalStorage` context, so every `GitClient` call inside
  it is recorded and stops when the operation is cancelled, without passing signals
  through each service.

## 12. Development and tests

```bash
cd ~/.git-workflow
npm install        # vitest
npm test           # tests/unit and tests/integration
```

Integration tests create temporary repositories and bare remotes whose paths contain
spaces and non-ASCII characters. They cover the workflow actions (staging, partial and
component commits, component push, isolated staging areas, saved selections, hooks),
registration and repository identification, configuration and modes, the Git services
(branches, history, stashes, fetch and pull), the app workspace, groups and Home, and the
account: hashing, lockout across restarts, password changes, the GitHub device flow
against a fake GitHub, and the credential helper. They run with
an isolated `HOME` and `GIT_CONFIG_GLOBAL` and never touch your repositories, your Git
configuration or your startup files.

To check the app itself, `npm run smoke` in `desktop/` starts with an empty, temporary
app data folder, creates an account with a random password, switches through Home, every
view and the first group's dashboard, locks the app and checks that a repository request
is refused, and reports renderer errors.

The Developer Workspace has more suites:

```bash
npm run test:e2e                          # the real app in Electron; needs npm install in desktop/
npm run test:coverage                     # line and branch coverage of src/
TEST_DOCKER_ENGINE=1 npm test             # also the tests that use your Docker Engine
```

The end-to-end tests use temporary folders and a fake Docker. The Docker Engine tests need
the image `redis:7`, create only objects named `gwtest…`, and remove them. To
check a packaged app, run `npm run pack` in `desktop/` and start the result with
`--smoke=<repository> --screenshots=<folder>`. Use a clone you can throw away: the smoke
run creates branches, commits and tags in it.
