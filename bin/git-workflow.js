#!/usr/bin/env node
// Entry point. Kept free of modern syntax and static imports so that an old Node.js
// prints a clear message instead of a syntax error.

var major = Number(process.versions.node.split('.')[0]);
var argv = process.argv.slice(2);

if (major >= 26) {
  import('../src/index.js').then(
    async function (module) {
      const { installSignalHandlers } = await import('../src/utils/signals.js');
      installSignalHandlers({
        onInterrupt() {
          process.stderr.write('\n⚠ Interrupted. Nothing further was changed.\n');
          process.exit(130);
        },
      });
      const code = await module.main(argv);
      process.exitCode = code;
    },
    function (error) {
      process.stderr.write('✖ git-workflow failed to start: ' + (error && error.message) + '\n');
      process.exit(1);
    },
  );
} else if (process.env.GIT_WORKFLOW_SHELL && argv[0] === 'add' && !(argv.length === 2 && argv[1] === '.')) {
  // "git add <paths>" from the shell integration is only taken over in repositories with
  // isolated staging areas. On a Node.js that cannot run the CLI it stays plain Git.
  Promise.all([import('node:child_process'), import('node:fs'), import('node:path')]).then(function (modules) {
    var child = modules[0];
    var git = nativeGit(modules[1], modules[2]);
    if (!git) {
      process.stderr.write('✖ git-workflow could not find Git on PATH; nothing was done.\n');
      process.exit(1);
    }
    var env = Object.assign({}, process.env, { GIT_WORKFLOW_ACTIVE: '1' });
    var result = child.spawnSync(git, argv, { stdio: 'inherit', env: env });
    if (result.error) {
      process.stderr.write('✖ git-workflow could not run Git: ' + result.error.message + '\n');
      process.exit(1);
    }
    process.exit(result.status === null ? 1 : result.status);
  });
} else {
  process.stderr.write(
    '✖ git-workflow requires Node.js 26 or newer (found ' +
      process.versions.node +
      ').\n' +
      '  → Install a current Node.js (e.g. "nvm install 26"), or bypass the workflow with: command git <args>\n',
  );
  process.exit(2);
}

/**
 * The Git executable, found like src/git/executor.js does: $GIT_WORKFLOW_GIT_BINARY, else
 * the first "git" in an absolute PATH entry (never one in the current directory).
 */
function nativeGit(fs, path) {
  if (process.env.GIT_WORKFLOW_GIT_BINARY) return process.env.GIT_WORKFLOW_GIT_BINARY;
  var dirs = (process.env.PATH || '').split(path.delimiter);
  for (var i = 0; i < dirs.length; i += 1) {
    if (!dirs[i] || !path.isAbsolute(dirs[i])) continue;
    var candidate = path.join(dirs[i], 'git');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (error) {
      // not here
    }
  }
  return null;
}
