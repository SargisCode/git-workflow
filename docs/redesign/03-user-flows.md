# 3. User flows

Each flow lists the steps, then what the user sees when it goes wrong.

1. **Register and open a project.** Home or Projects → *Register project* → choose a folder → the
   dialog lists what was found and which commands will be saved, and says that nothing is run →
   *Register* → the project opens on Overview.
   *Wrong:* folder already registered → that project opens. Folder missing later → banner on the
   project with *Locate…*.
2. **Create and run a configuration.** Run Manager → *New configuration* → name, project, command;
   ports, variables, steps and restart rules are folded → *Save* → *Start* on the row → the output
   opens beside it.
   *Wrong:* port taken → a dialog names the port and the program holding it.
3. **Inspect a running process.** Home → Running now, or Run Manager → Running → the row → state,
   project, PID, ports, processor and memory in one line, output below, the rest under *Details*.
4. **Terminal in a project.** Any project row or page → *Terminal* → a tab that carries the
   project's name, already in its folder.
5. **Start and inspect Compose.** Project → Services → *Start* → services with state → *Logs* or
   *Shell* in the row menu. The same is in Docker → Compose.
   *Wrong:* Docker is off → the row explains it and the action is disabled.
6. **Start a complete environment.** Environments → the environment → *Start* → "2 of 4 ready" and a
   state for each component in start order.
   *Wrong:* the first failed component is selected, with its message and its output; *Retry failed*.
7. **Inspect a failure.** Home → Needs attention → *Show output* → the run with its error, what to do
   next, raw detail, and the output.
8. **Review changes and commit.** Project → Git → *Open in Git* → Changes → files grouped by what
   happened to them → stage → choose the component → the staged list marks what is **in this commit**
   and what **stays staged** → the button names component, file count and branch.
9. **Find the logs of a resource.** The *Logs* action on that resource, or Logs → filter by project
   name. The viewer links back to the source.
