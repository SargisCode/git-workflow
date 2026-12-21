# 1. UX audit

Method: reading the renderer code, then running the real app with throwaway data (three Git
projects, four run configurations, one failing process, three containers) at 1000×680, 1360×860
and 1720×1050. Findings come from inspection, not from testing with users.

## Application structure

Electron, plain JavaScript modules and CSS, no framework. The renderer talks to the main process
through two channels: `invoke` for Git and `workspace.invoke` for everything else. A
`WorkspaceStore` holds one snapshot of projects, runs, environments, Docker state and terminals,
and every page redraws from it.

| Layer | Files |
|---|---|
| Shell and routing | `index.html`, `js/main.js`, `js/navigation.js`, `js/workspace/quick-open.js` |
| Workspace pages | `js/views/workspace/*.js` |
| Git pages | `js/views/*.js` and the Git dialogs in `js/` |
| Shared parts | `js/dom.js`, `js/ui.js`, `js/workspace/widgets.js`, `js/workspace/log-view.js` |
| Styles | `tokens.css`, `components.css`, `styles.css`, `workspace.css`, `shell.css` |

## Feature inventory

| Module | What it shows and does | Related to | Must be kept |
|---|---|---|---|
| Home | Counts per area, running work, projects, activity | All | Links to each area, start and stop, register |
| Projects | Search, tags, favourites, sort; detail with commands, Compose files, environments, Git, runs | All | Register and scan without running anything, relocate, one-off command, editor |
| Run Manager | Saved configurations, runs, log, input line, restart rules, resource use | Projects, Logs, Terminal | Every action and confirmation, port conflict explanation |
| Terminal | Tabs, splits, shells, find, copy, paste, reopen previous | Projects, containers | Session engine, saved layout, shortcuts, lock behaviour |
| Environments | Components, dependencies, profiles, start, stop, retry | Runs, Compose | Orchestration, order, profiles, retry and ignore port |
| Docker | Containers, images, volumes, networks, Compose, tasks | Projects, Logs, Terminal | Two-step confirmation for destructive work |
| Git | Repositories, groups, changes, history, branches, remotes, stashes, tags, and advanced dialogs | Projects | Component staging, isolated staging, all previews and confirmations |
| Monitoring | System, processes, ports, containers, service health | Runs, Docker | Port conflicts, ending a foreign process with confirmation |
| Logs | One viewer for all sources, search, severity, export | All | Following, pausing, limits, export |
| Settings | Thirteen categories | All | Every stored setting |

## UX problems

| # | Where | Problem | Effect |
|---|---|---|---|
| U1 | Home | Eight large cards repeat the sidebar and fill the first screen | Running work is below the fold |
| U2 | Home | A failed process appears only as a number | The user has to hunt for what failed |
| U3 | Home | Every start and stop is a row in Recent activity | Meaningful events drown |
| U4 | Projects | Compose files without services or state; no terminals or logs | The project page is not a working place |
| U5 | Run Manager | The Commands list does not mark what the right side shows | The user acts on the wrong process |
| U6 | Run Manager | No list of failed runs | Failures are mixed into history |
| U7 | Run Manager | Force stop is as prominent as Stop | Easy to end a process harshly |
| U8 | Run Manager | Nine fact rows push the log to three lines in a small window | Diagnosis needs scrolling |
| U9 | Environments | The graph is the only view of components, order and state | Hard to read; progress is not stated |
| U10 | Environments | An empty page says so twice, in the side list and in the main area | Wasted space |
| U11 | Git, Changes | Conflicts, deletions, renames and new files are one list with a letter | The letter has to be decoded |
| U12 | Git, Changes | The commit form does not mark which staged files the chosen component contains | Risk of a wrong assumption about the commit |
| U13 | Git, Changes | The summary field, and the reason why Commit is disabled, are cut off | The blocking reason is unreadable |
| U14 | Git, History | The commit list scrolls sideways | Titles are cut |
| U15 | Logs | Two toolbar rows; containers are separate from their project | Less room, slow to find a source |
| U16 | Logs | An error line differs only by text colour | Fails for people who do not see the colour |
| U17 | Terminal | A tab does not say which project it belongs to | Commands typed in the wrong place |
| U18 | Monitoring | Opens on processor and memory; port conflicts are on another tab | Problems are found late |

## Navigation problems

- N1. About twenty entries. At the default window size Logs is cut off.
- N2. Docker sections exist twice, in the sidebar and as tabs.
- N3. Git History and Branches lead to an empty page until a repository is open.
- N4. Projects and Git are separate worlds: with three Git projects registered, Git says "0 repositories".
- N5. The repositories page is titled "Home", so the app has two Homes.
- N6. The page name appears in the toolbar and again as a large heading.
- N7. Application Status is a second route into one settings category.

## Visual inconsistencies

- V1. The active entry in the sidebar shrinks to its text.
- V2. Most secondary text is 11 or 12 px.
- V3. Almost every block is a bordered card, so borders no longer mean anything.
- V4. Two kinds of tabs (underlined and segmented) for the same purpose.
- V5. A sparkle icon marks rule-based commit suggestions and updates. It suggests AI, which this
  product does not have.
- V6. The checkmark, the status and the row actions in tables sit on different baselines.

## Strategy

1. Fix structure first: one flat navigation, one title, projects as the hub.
2. Put problems before numbers on every page.
3. Give one clear main action per state; put rare and harsh actions in a menu.
4. Use lines and spacing for structure, cards only for independent groups.
5. Change the presentation only.

## What stays unchanged

Git, process, Docker, terminal and orchestration engines; the database and settings; every IPC
operation; confirmations and previews; keyboard shortcuts; the technology. No new dependency.
Registered projects reach the Git page through the existing `projects.git` operation.
