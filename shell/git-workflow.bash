# git-workflow — Bash integration.
#
# Defines a `git` shell function that starts the interactive workflow for exactly:
#
#     git add .      git commit      git push
#
# and, for repositories with isolated staging areas (staging.mode = isolated), for
#
#     git add <path>...    git add -p <path>...
#
# (the CLI runs exactly the native command when the repository does not use them).
# Every other invocation (git commit --amend, git push --force-with-lease,
# git -C dir add ., ...) is passed unchanged to the real Git binary via `command git`.
#
# The workflow only starts when ALL of these hold:
#   - stdin and stdout are terminals (scripts, pipes and IDEs get native Git),
#   - the current directory is inside a Git working tree,
#   - GIT_WORKFLOW_MODE is not "off" ("configured" mode, and the [workflow] mode
#     setting of the global or repository configuration, are applied by the CLI, which
#     then runs the same native Git command when the repository is not handled),
#   - the call does not come from a Git process git-workflow itself started
#     (GIT_WORKFLOW_ACTIVE=1), which prevents recursion.
#
# Native Git is always reached with `command git`, which skips shell functions and
# aliases, so this function can never call itself.
#
# Bypass once:      command git add .        (or: GIT_WORKFLOW_MODE=off git add .)
# Disable a shell:  export GIT_WORKFLOW_MODE=off
#
# Compatible with Bash 3.2+ (macOS system Bash).

if [ -z "${GIT_WORKFLOW_HOME:-}" ] && [ -n "${BASH_SOURCE[0]:-}" ]; then
  GIT_WORKFLOW_HOME="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)"
fi

# Succeeds when the arguments are one of the intercepted forms and the shell and
# repository are configured for the interactive workflow.
__git_workflow_should_intercept() {
  case "${GIT_WORKFLOW_MODE:-on}" in
    off | OFF | 0 | false | disabled) return 1 ;;
  esac
  [ "${GIT_WORKFLOW_ACTIVE:-}" = "1" ] && return 1
  case "$#" in
    1) [ "$1" = "commit" ] || [ "$1" = "push" ] || return 1 ;;
    # "git add <anything>": the CLI runs native Git unless the repository uses
    # isolated staging areas (then each path goes to its component's staging area).
    *) [ "$1" = "add" ] || return 1 ;;
  esac
  if [ "${GIT_WORKFLOW_REQUIRE_TTY:-1}" != "0" ]; then
    [ -t 0 ] && [ -t 1 ] || return 1
  fi
  [ "$(command git rev-parse --is-inside-work-tree 2>/dev/null)" = "true" ] || return 1
  return 0
}

# Runs the Node.js CLI. Fails closed: if it cannot start, nothing is staged/committed/pushed.
__git_workflow_run() {
  local __gw_node="${GIT_WORKFLOW_NODE:-node}"
  local __gw_cli="${GIT_WORKFLOW_CLI:-${GIT_WORKFLOW_HOME:-}/bin/git-workflow.js}"
  if ! command -v "$__gw_node" >/dev/null 2>&1; then
    printf '%s\n' "git-workflow: Node.js (\"$__gw_node\") was not found on PATH; nothing was done." \
      "  Use native Git with: command git $*" >&2
    return 127
  fi
  if [ ! -f "$__gw_cli" ]; then
    printf '%s\n' "git-workflow: CLI not found at \"$__gw_cli\" (check GIT_WORKFLOW_HOME); nothing was done." \
      "  Use native Git with: command git $*" >&2
    return 127
  fi
  GIT_WORKFLOW_SHELL=bash "$__gw_node" "$__gw_cli" "$@"
}

# Succeeds when Node.js and the CLI can be started.
__git_workflow_available() {
  command -v "${GIT_WORKFLOW_NODE:-node}" >/dev/null 2>&1 &&
    [ -f "${GIT_WORKFLOW_CLI:-${GIT_WORKFLOW_HOME:-}/bin/git-workflow.js}" ]
}

# `function` keyword: an existing `git` alias cannot break this definition.
function git {
  if __git_workflow_should_intercept "$@"; then
    # "git add <paths>" is only taken over in repositories with isolated staging areas:
    # when the CLI cannot start, it stays plain Git. ("git add ." / "git commit" /
    # "git push" fail closed instead: nothing is done.)
    if [ "$1" = "add" ] && ! { [ $# -eq 2 ] && [ "$2" = "." ]; } && ! __git_workflow_available; then
      command git "$@"
      return
    fi
    __git_workflow_run "$@"
  else
    command git "$@"
  fi
}

function git-workflow {
  __git_workflow_run "$@"
}
