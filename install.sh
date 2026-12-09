#!/bin/sh
# git-workflow — install (or update) the global installation.
#
# 1. Copies the program into ~/.git-workflow (bin/, src/, shell/, templates/, ...).
#    Your configuration (config/) and saved selections (state/) are never overwritten.
# 2. Installs its runtime dependency with npm (no install scripts are run).
# 3. Creates config/global/config from the template if it does not exist yet.
# 4. Adds (or updates) one marked block in your shell startup file, after showing it
#    and asking for confirmation. A timestamped backup is written first.
#
# Nothing is written into any Git repository, and no Git configuration or hook is changed.
#
# Usage: ./install.sh [options]
#
#   --prefix DIR    Install location (default: ~/.git-workflow)
#   --shell NAME    bash or zsh (default: detected from $SHELL)
#   --rc-file PATH  Startup file (default: ~/.zshrc; ~/.bashrc, or ~/.bash_profile on macOS)
#   --no-shell      Install the files only; leave every startup file alone
#   --print         Print the startup-file block and change nothing
#   --yes           Do not ask for confirmation (backups are still written)
#   --help          Show this help
set -eu

MARKER_BEGIN='# >>> git-workflow >>>'
MARKER_END='# <<< git-workflow <<<'
PROGRAM_DIRS='bin src shell templates tests'
PROGRAM_FILES='package.json package-lock.json README.md vitest.config.js install.sh uninstall.sh'

source_dir=$(cd "$(dirname "$0")" && pwd -P)
prefix="$HOME/.git-workflow"
shell_name=''
rc_file=''
no_shell=0
print_only=0
assume_yes=0

die() { printf 'install: %s\n' "$*" >&2; exit 1; }
info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) [ $# -ge 2 ] || die '--prefix needs a directory'; prefix=$2; shift 2 ;;
    --prefix=*) prefix=${1#*=}; shift ;;
    --shell) [ $# -ge 2 ] || die '--shell needs a value (bash or zsh)'; shell_name=$2; shift 2 ;;
    --shell=*) shell_name=${1#*=}; shift ;;
    --rc-file) [ $# -ge 2 ] || die '--rc-file needs a path'; rc_file=$2; shift 2 ;;
    --rc-file=*) rc_file=${1#*=}; shift ;;
    --no-shell) no_shell=1; shift ;;
    --print) print_only=1; shift ;;
    -y | --yes) assume_yes=1; shift ;;
    -h | --help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

case "$prefix" in
  /*) ;;
  *) die "--prefix must be an absolute path (got \"$prefix\")" ;;
esac
prefix=${prefix%/}

# ---------------------------------------------------------------- shell detection
[ -n "$shell_name" ] || shell_name=$(basename "${SHELL:-}")
case "$shell_name" in
  zsh | bash) ;;
  *)
    [ "$no_shell" -eq 1 ] || die "unsupported or undetected shell \"$shell_name\"; pass --shell bash or --shell zsh (or --no-shell)"
    shell_name=zsh ;;
esac
if [ "$no_shell" -eq 0 ]; then
  if [ -z "$rc_file" ]; then
    if [ "$shell_name" = zsh ]; then
      rc_file="${ZDOTDIR:-$HOME}/.zshrc"
    elif [ "$(uname -s)" = Darwin ] && [ -f "$HOME/.bash_profile" ]; then
      # macOS terminals start login shells, which read ~/.bash_profile (not ~/.bashrc).
      rc_file="$HOME/.bash_profile"
    else
      rc_file="$HOME/.bashrc"
    fi
  fi
fi

quoted_prefix=$(printf '%s' "$prefix" | sed "s/'/'\\\\''/g")
snippet="$MARKER_BEGIN
# Interactive Git workflow for: git add . / git commit / git push
# Managed by $prefix/install.sh — remove with $prefix/uninstall.sh
export GIT_WORKFLOW_HOME='$quoted_prefix'
[ -f \"\$GIT_WORKFLOW_HOME/shell/git-workflow.$shell_name\" ] && . \"\$GIT_WORKFLOW_HOME/shell/git-workflow.$shell_name\"
$MARKER_END"

if [ "$print_only" -eq 1 ]; then
  [ "$no_shell" -eq 0 ] || die '--print and --no-shell cannot be combined'
  info "Add these lines to $rc_file:"
  info ''
  info "$snippet"
  exit 0
fi

# ---------------------------------------------------------------- preconditions
command -v git >/dev/null 2>&1 || die 'Git was not found on PATH.'
command -v node >/dev/null 2>&1 || die 'Node.js was not found on PATH; git-workflow needs Node.js 26 or newer.'
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$node_major" -ge 26 ] 2>/dev/null || die "Node.js $(node --version) found; git-workflow needs Node.js 26 or newer."
[ -f "$source_dir/bin/git-workflow.js" ] || die "incomplete sources: $source_dir/bin/git-workflow.js is missing"

parent=$(dirname "$prefix")
mkdir -p "$parent"
if [ "$(git -C "$parent" rev-parse --is-inside-work-tree 2>/dev/null || true)" = true ]; then
  warn "$prefix is inside a Git working tree ($(git -C "$parent" rev-parse --show-toplevel)); git-workflow should live outside your repositories."
fi

# ---------------------------------------------------------------- program files
mkdir -p "$prefix"
prefix_real=$(cd "$prefix" && pwd -P)
if [ "$prefix_real" = "$source_dir" ]; then
  info "Updating in place: $prefix"
else
  info "Installing program files into $prefix"
  staging=$(mktemp -d "$prefix/.install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT INT TERM
  for name in $PROGRAM_DIRS $PROGRAM_FILES; do
    [ -e "$source_dir/$name" ] && cp -R "$source_dir/$name" "$staging/$name"
  done
  # Replace only our own program files; config/ and state/ are never touched.
  for name in $PROGRAM_DIRS $PROGRAM_FILES; do
    [ -e "$staging/$name" ] || continue
    rm -rf "$prefix/$name"
    mv "$staging/$name" "$prefix/$name"
  done
  rm -rf "$staging"
  trap - EXIT INT TERM
fi

if [ "${GIT_WORKFLOW_INSTALL_SKIP_DEPS:-0}" = 1 ]; then
  info 'Skipping runtime dependencies (GIT_WORKFLOW_INSTALL_SKIP_DEPS=1)'
elif command -v npm >/dev/null 2>&1; then
  info 'Installing runtime dependencies (npm ci --omit=dev --ignore-scripts)'
  (cd "$prefix" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null) ||
    die "npm ci failed in $prefix; run it there manually to see why."
elif [ ! -d "$prefix/node_modules/@inquirer/prompts" ]; then
  die 'npm was not found and dependencies are not installed.'
fi

# ---------------------------------------------------------------- user data
mkdir -p "$prefix/config/global" "$prefix/config/repositories" "$prefix/state"
chmod 700 "$prefix/state"
if [ -e "$prefix/config/global/config" ]; then
  info "Keeping your global configuration: $prefix/config/global/config"
else
  cp "$prefix/templates/global.config" "$prefix/config/global/config"
  info "Created $prefix/config/global/config"
fi

if [ "$no_shell" -eq 1 ]; then
  info 'Shell startup files were not changed (--no-shell). To enable the workflow, add:'
  info ''
  info "$snippet"
  exit 0
fi

# ---------------------------------------------------------------- startup file
unique_backup() {
  candidate="$1.git-workflow-backup.$(date +%Y%m%d%H%M%S)"
  n=1
  while [ -e "$candidate" ] || [ -L "$candidate" ]; do
    candidate="$1.git-workflow-backup.$(date +%Y%m%d%H%M%S).$n"
    n=$((n + 1))
  done
  printf '%s' "$candidate"
}

confirm() {
  [ "$assume_yes" -eq 1 ] && return 0
  if [ ! -r /dev/tty ] || ! { exec 3</dev/tty; } 2>/dev/null; then
    die "no terminal available to confirm; $rc_file was not changed. Re-run with --yes, or add the block yourself (--print). The program files are installed."
  fi
  printf '%s [y/N] ' "$1"
  answer=''
  read -r answer <&3 || answer=''
  exec 3<&-
  case "$answer" in y | Y | yes | YES) return 0 ;; *) return 1 ;; esac
}

existing=0
if [ -f "$rc_file" ]; then
  existing=$(grep -cxF "$MARKER_BEGIN" "$rc_file" || true)
  ends=$(grep -cxF "$MARKER_END" "$rc_file" || true)
  if [ "$existing" -gt 1 ] || [ "$existing" -ne "$ends" ]; then
    die "$rc_file contains $existing start and $ends end marker(s) of a git-workflow block; fix it by hand (nothing was changed)."
  fi
  # Anything outside our block that would stop the function from taking effect.
  outside=$(awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" '$0==b{s=1} !s{print} $0==e{s=0}' "$rc_file")
  if printf '%s\n' "$outside" | grep -Eq '^[[:space:]]*alias[[:space:]]+git='; then
    warn "$rc_file defines an alias named \"git\"; aliases take precedence over functions, so the workflow will not start until it is removed."
  fi
  if printf '%s\n' "$outside" | grep -Eq '^[[:space:]]*(function[[:space:]]+git([[:space:]]|\(|\{|$)|git[[:space:]]*\(\))'; then
    warn "$rc_file already defines a \"git\" function; whichever is defined last wins."
  fi
fi

if [ "$existing" -eq 1 ]; then
  current=$(awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" '$0==b{s=1} s{print} $0==e{s=0}' "$rc_file")
  if [ "$current" = "$snippet" ]; then
    info "git-workflow is already installed in $rc_file; it was not changed."
    info "Installation complete: $prefix"
    exit 0
  fi
  info "$rc_file already has a git-workflow block:"
  printf '%s\n' "$current" | sed 's/^/  - /'
  info 'It will be replaced (in place) by:'
  printf '%s\n' "$snippet" | sed 's/^/  + /'
  confirm 'Replace the block?' || { info "Skipped; $rc_file was not changed."; exit 1; }
  backup=$(unique_backup "$rc_file")
  cp -p "$rc_file" "$backup"
  tmp=$(mktemp "${TMPDIR:-/tmp}/git-workflow-install.XXXXXX")
  block_file=$(mktemp "${TMPDIR:-/tmp}/git-workflow-block.XXXXXX")
  printf '%s\n' "$snippet" >"$block_file"
  awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" -v f="$block_file" '
    $0 == b { while ((getline line < f) > 0) print line; skip = 1; next }
    skip { if ($0 == e) skip = 0; next }
    { print }
  ' "$rc_file" >"$tmp"
  # Write through the existing file so symlinks and permissions are preserved.
  cat "$tmp" >"$rc_file"
  rm -f "$tmp" "$block_file"
  info "Updated $rc_file (backup: $backup)"
else
  info "This block will be appended to $rc_file:"
  printf '%s\n' "$snippet" | sed 's/^/  + /'
  confirm 'Proceed?' || { info "Skipped; $rc_file was not changed."; exit 1; }
  if [ -f "$rc_file" ]; then
    backup=$(unique_backup "$rc_file")
    cp -p "$rc_file" "$backup"
    if [ -s "$rc_file" ] && [ "$(tail -c 1 "$rc_file" | od -An -c | tr -d ' ')" != '\n' ]; then
      printf '\n' >>"$rc_file"
    fi
    printf '\n%s\n' "$snippet" >>"$rc_file"
    info "Updated $rc_file (backup: $backup)"
  else
    mkdir -p "$(dirname "$rc_file")"
    printf '%s\n' "$snippet" >"$rc_file"
    info "Created $rc_file"
  fi
fi

if [ "$shell_name" = bash ] && [ "$(uname -s)" = Darwin ] && [ "$rc_file" = "$HOME/.bashrc" ]; then
  warn 'macOS Terminal starts login shells, which read ~/.bash_profile; make sure it sources ~/.bashrc.'
fi
info "Installation complete: $prefix"
info "Open a new terminal, or run:  source $rc_file"
info 'Bypass the workflow at any time with:  command git <args>'
