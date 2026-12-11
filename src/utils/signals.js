let activeChildren = 0;
let installed = false;

export function childStarted() {
  activeChildren += 1;
}

export function childFinished() {
  activeChildren = Math.max(0, activeChildren - 1);
}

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
