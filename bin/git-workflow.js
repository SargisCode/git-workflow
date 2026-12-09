#!/usr/bin/env node
// Entry point. Kept free of modern syntax and static imports so that an old Node.js
// prints a clear message instead of a syntax error.

var major = Number(process.versions.node.split('.')[0]);
if (major < 26) {
  process.stderr.write(
    '✖ git-workflow requires Node.js 26 or newer (found ' +
      process.versions.node +
      ').\n' +
      '  → Install a current Node.js (e.g. "nvm install 26"), or bypass the workflow with: command git <args>\n',
  );
  process.exit(2);
}

import('../src/index.js').then(
  async function (module) {
    const { installSignalHandlers } = await import('../src/utils/signals.js');
    installSignalHandlers({
      onInterrupt() {
        process.stderr.write('\n⚠ Interrupted. Nothing further was changed.\n');
        process.exit(130);
      },
    });
    const code = await module.main(process.argv.slice(2));
    process.exitCode = code;
  },
  function (error) {
    process.stderr.write('✖ git-workflow failed to start: ' + (error && error.message) + '\n');
    process.exit(1);
  },
);
