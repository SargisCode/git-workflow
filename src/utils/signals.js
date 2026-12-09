/**
 * Process-wide signal handling.
 *
 * Ctrl+C while a prompt is open is handled by @inquirer (it throws ExitPromptError).
 * Ctrl+C while we are computing (no prompt, no interactive Git child) exits with 130.
 * Ctrl+C while an interactive Git child (commit/push) runs is delivered to the child by
 * the terminal; we stay alive to report what Git did.
 */

let activeChildren = 0;
let installed = false;

export function childStarted() {
  activeChildren += 1;
}

export function childFinished() {
  activeChildren = Math.max(0, activeChildren - 1);
}

/**
 * @param {{ onInterrupt: () => void }} handlers Called when the process should stop.
 */
export function installSignalHandlers({ onInterrupt }) {
  if (installed) return;
  installed = true;
  process.on('SIGINT', () => {
    if (activeChildren > 0) return;
    onInterrupt();
  });
  process.on('SIGHUP', () => {
    if (activeChildren > 0) return;
    onInterrupt();
  });
}
