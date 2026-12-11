if [[ -z "${GIT_WORKFLOW_HOME:-}" ]]; then
  GIT_WORKFLOW_HOME="${${(%):-%x}:A:h:h}"
fi

__git_workflow_should_intercept() {
  emulate -L zsh
  case "${GIT_WORKFLOW_MODE:-on}" in
    off|OFF|0|false|disabled) return 1 ;;
  esac
  [[ "${GIT_WORKFLOW_ACTIVE:-}" == "1" ]] && return 1
  case "$#" in
    1) [[ "$1" == "commit" || "$1" == "push" ]] || return 1 ;;
    *) [[ "$1" == "add" ]] || return 1 ;;
  esac
  if [[ "${GIT_WORKFLOW_REQUIRE_TTY:-1}" != "0" ]]; then
    [[ -t 0 && -t 1 ]] || return 1
  fi
  [[ "$(command git rev-parse --is-inside-work-tree 2>/dev/null)" == "true" ]] || return 1
  return 0
}

__git_workflow_run() {
  emulate -L zsh
  local node_bin="${GIT_WORKFLOW_NODE:-node}"
  local cli="${GIT_WORKFLOW_CLI:-${GIT_WORKFLOW_HOME:-}/bin/git-workflow.js}"
  if ! command -v "$node_bin" >/dev/null 2>&1; then
    print -ru2 -- "git-workflow: Node.js (\"$node_bin\") was not found on PATH; nothing was done."
    print -ru2 -- "  Use native Git with: command git $*"
    return 127
  fi
  if [[ ! -f "$cli" ]]; then
    print -ru2 -- "git-workflow: CLI not found at \"$cli\" (check GIT_WORKFLOW_HOME); nothing was done."
    print -ru2 -- "  Use native Git with: command git $*"
    return 127
  fi
  GIT_WORKFLOW_SHELL=zsh "$node_bin" "$cli" "$@"
}

__git_workflow_available() {
  emulate -L zsh
  command -v "${GIT_WORKFLOW_NODE:-node}" >/dev/null 2>&1 &&
    [[ -f "${GIT_WORKFLOW_CLI:-${GIT_WORKFLOW_HOME:-}/bin/git-workflow.js}" ]]
}

function git {
  if __git_workflow_should_intercept "$@"; then
    if [[ "$1" == "add" && ! ( $# -eq 2 && "$2" == "." ) ]] && ! __git_workflow_available; then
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
