# 4. Wireframes and layout alternatives

## Home: four directions

| Direction | Layout | For | Against |
|---|---|---|---|
| A. Navigation first | Large module cards, then work | Easy on day one | Repeats the sidebar every day; work is below the fold |
| B. Project first | Grid of projects fills the page | Matches how people think | Failures and services outside projects are invisible |
| C. Operational | Tables of processes, containers, resources | Best for diagnosis | Reads like Monitoring; poor starting point |
| **D. Balanced (chosen)** | Problems, module strip, projects beside running work, activity | Answers "what needs me?" then "where was I?" | More kinds of content; needs strict limits per block |

Chosen first: D. On 21 December 2026 the owner supplied a mockup, and Home now follows it:
eight large cards and three status panels. Its welcome banner was removed later at the owner's request. That is direction A with the strengths of
D kept: "Needs attention" stays above the cards, and every card shows live state.

```
┌ Needs attention (1), only when there is something ─────────────────┐
[Git        ] [Projects    ] [Run Manager] [Terminal]
[Docker     ] [Environments] [Monitoring ] [Logs    ]
┌ Running processes ─┐ ┌ Docker status ─┐ ┌ System resources ─┐
┌ Recent projects ──────────────┐ ┌ Recent activity ───────────┐
```

## Projects

```
Projects                                                  [+ Add project]
[All 3] [Express 3] [Node.js 3]        [search] [show ▾] [sort ▾]  ▦ ☰
┌ SH  shop                    ☆ ┐ ┌ BI  billing-api             ☆ ┐
│     Node.js · Express         │ │     Node.js                   │
│ ● Running  opened 2 min ago → │ │ ● Not running               → │
```

An open project fills the page: name and actions, then the tabs Overview, Run, Services, Git, Logs.
The breadcrumb leads back.

## Run Manager

```
Configurations | Running 2 | Failed 1 | History      [Stop all] [New configuration]
┌ search ─────────────┐ web  ● Running                 [Stop] [Restart] [⋯]
│ shop                │ node server.js
│ ▌web        ● ⟳ ◼ ⋯│ shop · PID 412 · 4m · port 3000 · 1% · 40 MB   ▸ Details
│  worker      ▶ ⋯   │ ┌ search │ All lines ▾ │ 120 lines   ⏸ ↓ ⧉ ⋯ ┐
│ billing-api         │ │ 11:02:01  listening                          │
│  migrate  ✕  ▶ ⋯   │ └──────────────────────────────────────────────┘
└─────────────────────┘ [Send a line to the process                ] [Send]
```

## Environment

```
Full stack  ◐ Partially running      [Retry failed] [Restart] [Stop] [Logs] [⋯]
┌ compose.yml ┐ →  ┌ web     :3000 ┐      ┌ Details ───────────┐
│ ● Ready     │ →  │ migrate ✕     │      │ Started, uptime    │
components in the order they start, each with its own start or stop
output of the selected component
```

## Git changes

```
Changes        │ All changes 6  [Discard all] [Stage all] │ file name    diff
 All changes 6 │ Staged 3                   [Unstage all] │
 Staged      3 │  backend   In this commit                │
 Unstaged    2 │   ☑ M index.js                           │
 Untracked   1 │  frontend  Stays staged                  │
───────────────┴──────────────────────────────────────────┴──────────────────
2 other staged files are not part of this commit and stay staged.
[backend ▾] [feat ▾] [scope] [summary……………] [Commit 1 file of backend to main]
```

The mockup's button reads "Commit (3)". The longer label stays, because it names what is committed.

## Logs, Docker, Monitoring

Logs: sources grouped by project on the left, one toolbar row, a link to the source above the
output. Docker: connection line, then counts that open or filter their list; containers grouped by
Compose project. Monitoring: Overview starts with problems (failures, unhealthy services, port
conflicts), then resources; the other tabs are tables.
