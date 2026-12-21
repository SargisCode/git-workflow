# 6. Validation and visual QA

Checked on 21 December 2026 on macOS, with the real app, three demo projects and a stand-in for
the Docker command. Nobody outside the project has tried the design yet, so this shows that the
tasks can be done and where they are. It does not show that people find them faster.

## Tasks

A script did each task through the interface, in dark and in light. All passed.

| Task | Path | Checked result |
|---|---|---|
| A. Find a project | Search in the header, type, Enter | The project opens |
| B. Start a process | Run Manager, Start on its row | The process is running |
| C. Diagnose a failure | Home, Needs attention, Show output | The log with the refused connection |
| D. Manage Docker | Docker, Containers, Stop on its row | The container shows Exited |
| E. Understand an environment | Environments | Order, "2 of 3 ready" and the failed component |
| F. Create a commit | Git, Changes | Only the chosen component is committed; the others stay staged |

## Found and fixed while validating

- Commit was offered in a repository that is not registered, and then failed. The form now says so
  first and has the Register button.
- After a commit, its message stayed in the form for the next component. It is cleared now. This
  was older than the redesign; an end-to-end test covers it.
- The log search box and the commit form were cut off in small windows.
- Notifications covered the Commit button. They now appear at the bottom left.
- The Docker page explained a stopped engine twice.
- The controls above Branches were stacked. Also older than the redesign.

## Contrast

Lowest ratio on the resting surfaces, a hovered row, a selected row, and the tinted background of
the same tone. Text needs 4.5, control borders and focus rings 3.

| Token | Dark | Light |
|---|---|---|
| Primary text | 12.3 / 11.2 / 9.5 | 15.0 / 13.9 / 12.7 |
| Secondary text | 7.1 / 6.5 / 5.5 / 5.7 | 7.4 / 6.9 / 6.2 / 6.4 |
| Muted text | 6.0 / 5.4 / 4.6 / 4.8 | 5.9 / 5.5 / 5.0 / 5.1 |
| Accent text | 6.5 / 5.9 / 5.0 / 5.4 | 6.1 / 5.7 / 5.2 / 5.3 |
| Success | 6.6 / 6.0 / 5.1 / 4.9 | 6.1 / 5.7 / 5.2 / 5.3 |
| Warning | 7.0 / 6.3 / 5.4 / 5.3 | 6.4 / 6.0 / 5.4 / 5.6 |
| Danger | 6.2 / 5.7 / 4.8 / 5.2 | 5.9 / 5.4 / 5.0 / 5.1 |
| Info | 6.2 / 5.6 / 4.8 / 4.9 | 5.4 / 5.0 / 4.5 / 4.7 |
| Control border | 4.3 / 3.9 / 3.3 | 3.8 / 3.5 / 3.2 |
| Focus ring | 5.8 / 5.2 / 4.5 | 5.0 / 4.7 / 4.2 |

The script also measured the drawn text of the main pages and tabs, about 2,300 pieces in each
theme: none was below 4.5, apart from disabled controls, which are exempt.

## Keyboard and size

- 25 Tab stops in a row on Changes all had a visible focus mark.
- Arrow keys change tabs. Focus stays inside a dialog, Escape closes it and focus returns.
- Every button and field has a name. Text is 12 px or more, except initials in small avatars.
- Click areas are at least 24 px, except short names in tables, which are links in text. The
  stage boxes in Changes are drawn at 18 px but react to clicks in a 25 px square.
- Dragging a repository onto another group moves it; the menu does the same without dragging.

## Sizes and states

The first version of the redesign was captured at 1000 × 680, 1360 × 860 and 1720 × 1050; the
mockup version is described below. Nothing was outside the window and there were no console errors.
Also checked: first
start, nothing running, a failed process, a partly started environment, and Docker not running.

## Not checked

- People other than the author, and screen readers.
- Windows and Linux.
- A real Docker engine, and very large repositories or logs.
- The desktop smoke test (`--smoke`) stops at its branch menu step. The version from before the
  redesign stops at the same step, so what comes after it was not covered by that test.

## After the mockup

The tasks above and the contrast checks were repeated in dark and light on the layout from the owner's
mockup, at 1360 px. Screenshots were
taken in dark at 1000, 1360 and 1720 px and in light at 1360 px, not of every page at every size. Found and fixed: the commit confirmation covered the new commit
bar; Docker counts stayed visible after the engine stopped; container counts took up to 20 seconds to
appear on Home; in small windows the environment flow pushed Details out of view. The Docker stand-in has no images, volumes, networks or measurements, so those counts
and the container graph were not seen with real data.
