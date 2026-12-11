if [ -z "${GIT_WORKFLOW_HOME:-}" ] && [ -n "${BASH_SOURCE[0]:-}" ]; then
  GIT_WORKFLOW_HOME="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)"
fi

__git_workflow_should_intercept() {
  case "${GIT_WORKFLOW_MODE:-on}" in
    off | OFF | 0 | false | disabled) return 1 ;;
  esac
  [ "${GIT_WORKFLOW_ACTIVE:-}" = "1" ] && return 1
  case "$#" in
    1) [ "$1" = "commit" ] || [ "$1" = "push" ] || return 1 ;;
    *) [ "$1" = "add" ] || return 1 ;;
  esac
  if [ "${GIT_WORKFLOW_REQUIRE_TTY:-1}" != "0" ]; then
    [ -t 0 ] && [ -t 1 ] || return 1
  fi
  [ "$(command git rev-parse --is-inside-work-tree 2>/dev/null)" = "true" ] || return 1
  return 0
}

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

__git_workflow_available() {
  command -v "${GIT_WORKFLOW_NODE:-node}" >/dev/null 2>&1 &&
    [ -f "${GIT_WORKFLOW_CLI:-${GIT_WORKFLOW_HOME:-}/bin/git-workflow.js}" ]
}

function git {
  if __git_workflow_should_intercept "$@"; then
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
