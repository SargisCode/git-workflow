# 2. Information architecture and navigation

## Sidebar

```
Home · Projects · Run Manager · Terminal · Docker · Environments · Monitoring · Logs
─────────
Git · Settings
─────────
System healthy / 2 need attention
```

Ten entries, no nesting and, following the owner's mockup, no section labels. All fit at the minimum
window height.

| Before | Now | Why |
|---|---|---|
| Docker sections under Docker | Tabs on the Docker page | They were listed twice |
| Git History, Branches | Tabs of an open repository | They mean nothing without one |
| Repositories | Git | One name for the area |
| Groups under Repositories | On the Git page; a row of groups on each group page | Drag and drop still works on both |
| Application Status | Settings → Application status, with the update badge on Settings | It was a settings category |

Badges: running processes (or failures when nothing runs), open terminals, active environments,
uncommitted files of the open repository. Each has a spoken description.

Collapsed (by choice, or below 1100 px) only icons remain, with a tooltip. `Cmd/Ctrl+B` switches.
All entries are buttons in reading order, so Tab and Enter work everywhere.

## Toolbar

Global things only: sidebar switch, location, search (`Cmd/Ctrl+K`), Docker state, new terminal,
refresh, notifications, account. A main page starts with its icon, name, purpose and
actions; deeper pages show their name in the toolbar with a breadcrumb. Tabs or filters follow.

## Location

| Place | Breadcrumb |
|---|---|
| A project | Projects › shop |
| A repository page | Git › shop › Changes |
| A group | Git › Shop group |

## A project is the hub

| Tab | Content | Continues in |
|---|---|---|
| Overview | State of commands, services and Git; commands; recent runs; open terminals | — |
| Run | All commands, one-off command, runs | Run Manager |
| Services | Compose services with their state, environments | Docker, Environments |
| Git | Branch, changes, last commit | Git, with this repository open |
| Logs | Output of this project's runs and services | Logs |

The tabs summarise and offer the frequent action. Rare actions stay in the module, so nothing is
built twice.

## Rules for links

- A click on a named thing opens that thing, not its list.
- A failure links to the failed run and its output.
- Everything that belongs to a project shows the project's name.
