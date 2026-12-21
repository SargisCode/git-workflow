# Developer Workspace

The workspace runs and watches what is around your code: projects, processes, terminals,
Docker and whole development environments. It works locally, needs no account beyond the
app's own sign-in, and sends nothing anywhere.

1. [Using it](#using-it)
2. [Environment variables and secrets](#environment-variables-and-secrets)
3. [What happens when you quit](#what-happens-when-you-quit)
4. [Data on disk](#data-on-disk)
5. [Security](#security)
6. [Architecture](#architecture)
7. [Limits](#limits)

## Using it

The sidebar has one entry per area: Home, Projects, Run Manager, Terminal, Docker, Environments,
Monitoring and Logs, then Git and Settings. The line at its foot says whether anything needs
attention and opens Home. Pages with several parts, such as Docker, have tabs at the top, and the header shows
where you are. The button at the top left, or `Cmd/Ctrl+B`, collapses the sidebar to icons;
narrow windows start collapsed. Application status is a section of Settings.

| Page | What it does |
|---|---|
| Home | What needs attention first, then a card per area with its live state, running processes, Docker status, system resources, recent projects and recent activity |
| Projects | Register folders (Git or not), tags, favorites, search, filters, editors; detects technologies and suggests commands. Shown as cards or as a list. An open project has tabs: Overview, Run, Services, Git and Logs |
| Run Manager | Tabs for configurations, running, failed and past runs; one-time commands, live logs, input, restart |
| Terminal | Real shell sessions with tabs, splits and search, and a status bar with the state, process ID, expected ports and folder |
| Environments | Several services started together in dependency order, with readiness checks and profiles, drawn as a flow |
| Docker | Counts that also filter, then containers grouped by Compose project (details in a side panel with logs, inspect, stats and a shell), images, volumes, networks, Compose projects and running tasks |
| Monitoring | System resources, processes started here, TCP ports with conflicts, running containers and service health |
| Logs | Every log source on the left: Prism itself, processes, environments, containers, Compose, Docker tasks and terminals. Search, filter by stream and level, pause, copy, export and clear |
| Git | Everything described in the README |

**Shortcuts** (`Cmd` on macOS, `Ctrl` elsewhere):

| Shortcut | Action |
|---|---|
| `Cmd/Ctrl+K` | Search projects, repositories, run configurations, environments, containers and commands |
| `Cmd/Ctrl+Shift+H` | Home |
| `Cmd/Ctrl+Shift+T` | New terminal |
| `Cmd/Ctrl+R` | Refresh the current page |
| `Cmd/Ctrl+,` | Settings |
| `Cmd/Ctrl+B` | Collapse or expand the sidebar |
| `Cmd/Ctrl+0` | Git |

On Linux the menu shortcuts are switched off while a terminal has the focus, so `Ctrl+K`,
`Ctrl+R`, `Ctrl+B` and the rest reach the shell. Right-click a project, repository, process,
container, terminal tab or environment for its actions; only actions that delete or discard
something ask first.

**Registering a project only reads files.** Nothing is installed, executed or changed.
The suggested commands are saved only if you select them. Removing a project leaves its
folder alone.

**Started and ready are different.** A process is *running* once it has started and
*ready* once its check passes: a TCP port, an HTTP address and status, a command, the
health of a container, or simply that the process exists. Environments wait for *ready*
by default; a component can also wait until another has *started* or *finished*. If a
component fails, what depends on it does not start, what already runs stays visible, and
**Retry failed** starts only the rest. Circular dependencies are refused when you save.

**Occupied ports.** If an expected port is taken, the start is refused and the app shows
the process that holds it. It never ends a process it did not start, unless you choose
that and confirm it for that exact process.

**Closing a terminal** ends its shell and the programs in it. A terminal that shows a run
from Run Manager is only a view: closing it leaves the process running.

## Environment variables and secrets

Later sources win:

1. the environment the app itself was started with,
2. the environment file (`.env`…),
3. the run configuration,
4. the environment (orchestration),
5. the component in that environment.

The operating system's own environment is never changed. An environment file with syntax
the app cannot read is refused with the line numbers, not guessed at.

A variable marked as secret is encrypted with the operating system's key store (Keychain
on macOS, libsecret or KWallet on Linux) and is shown only when you press **Show**. On
Linux without a keyring the app refuses to store it; it never falls back to plain text.
Values of secrets, and of variables whose names look sensitive, are replaced in captured
logs. That replacement finds exact values only: a program that prints a secret encoded or
split is not caught. The Compose configuration view hides values by variable name, so a
password under an ordinary name, or inside a command, is still shown.

## What happens when you quit

Each run configuration and each environment either stops or keeps running when the app
quits; the default is under **Settings → Processes**. The app asks first if something
would be stopped. Kept processes are started by a small helper process that survives the
app and goes on writing their logs. At the next start, every recorded execution is
compared with the real process (PID **and** start time) before it is shown as running.

Stopping asks politely first (`SIGTERM`), waits for the configured time, then ends the
whole process tree by force if you allow that. Quitting never removes containers or
volumes.

If a process cannot be confirmed as the one the app started, the app says so and sends
it no signal.

The app opens once per data folder. Starting it again brings the open window forward,
and `--repo=<folder>` then opens that repository in it.

When macOS logs out or shuts down, the app does not hold it up: it asks its processes to
quit and closes at once, without the usual wait or forced stop.

Terminal layout is restored, shells are not: a terminal after a restart is a new shell
and is labelled that way.

## Data on disk

Everything is in the app's data folder, under `workspace/`:

- `workspace.db`: SQLite, with versioned migrations and enforced foreign keys. It never
  decides whether a process is alive.
- `logs/`: one rotating log per execution. Size, number and age are limited under
  **Settings → Logs**.
- `supervised/`: control files of processes that outlive the app.

## Security

- The page cannot run anything itself. It calls named operations; each has a schema for
  its input and its answer, and unknown operations or fields are refused.
- Nothing is available while the app is locked, including terminal output and events.
- Deleting, pruning, forced stops and ending foreign processes take two steps: the main
  process describes the effect and issues a token that works once, for a short time, for
  exactly those arguments.
- Commands are a program and a list of arguments. A shell is involved only in terminals
  and in configurations where you turned it on.
- Commands run with your own permissions. The app never asks for more.
- Values of container variables that look sensitive are masked until you ask for them.

**What this does not protect against:** commands you configure, and shells you open, can
do whatever you can do. Other programs running as you can read the same files.

## Architecture

```text
src/workspace/
  index.js          DeveloperWorkspace: wires the services, start, snapshot, shutdown
  core/             database and migrations, event bus, schemas, errors, redaction, jobs
  platform/         darwin, linux, windows: processes, ports, shells, process trees
  projects/         ProjectService, discovery and detectors, editors
  run/              RunConfigurationService, ProcessService (state machine), supervisor,
                    health checks, ports, logs, dotenv, variable precedence
  terminal/         TerminalService (pseudoterminals, flow control, sessions)
  docker/           DockerService, ComposeService over the Docker CLI
  orchestration/    environments, dependency graph, start, stop and retry
  monitoring/       metrics, notifications, activity, log center
  settings/         settings, secrets, variables
  ipc/              operations (the only entry point), router, shapes, confirmations
desktop/
  workspace.js      WorkspaceBridge: IPC, events, dialogs, system notifications
  secret-cipher.js  encryption through Electron safeStorage
  vendor.js         the only library files the page may load
  renderer/js/workspace/        store, widgets, editors, terminal pane, log view
  renderer/js/views/workspace/  one file per module
```

- Services know nothing about Electron. The pseudoterminal, YAML parser, cipher and
  dialogs are passed in, so the tests run them in plain Node.js.
- A service uses the public methods of others, never their tables. Reactions (activity,
  notifications, the window) go through the event bus.
- The window loads one snapshot and then applies events. It holds no rules of its own.
- Everything that differs between systems is in `platform/`.
- To recognise another technology, add a detector to `projects/detectors.js`.
- To change the database, append a migration to `core/migrations.js`. Never edit one that
  has been released.

## Limits

- The interface is in English only.
- Docker goes through the Docker CLI; remote hosts work only as far as a Docker context
  supports them.
- Container figures come from `docker stats`, process figures from the operating system;
  both are samples, not exact measurements.
- Ports of other users' processes may appear without a process name.
- Windows code exists behind the same interface but is not verified.
