#!/bin/sh
# git-workflow — remove the shell integration (and optionally the program files).
#
# Removes only the block between "# >>> git-workflow >>>" and "# <<< git-workflow <<<"
# from your startup files; everything else in them is kept byte for byte. A timestamped
# backup is written first and you are asked to confirm.
#
# Usage: ~/.git-workflow/uninstall.sh [options]
#
#   --shell NAME     Only clean the startup files of bash or zsh
#   --rc-file PATH   Only clean this file
#   --remove-files   Also delete the program files (bin/, src/, node_modules/, ...).
#                    Your configuration (config/) and state (state/) are always kept.
#   --yes            Do not ask for confirmation
#   --help           Show this help
#
# Without --shell/--rc-file, ~/.zshrc, ~/.bashrc and ~/.bash_profile are checked.
set -eu

MARKER_BEGIN='# >>> git-workflow >>>'
MARKER_END='# <<< git-workflow <<<'
PROGRAM_DIRS='bin src shell templates tests node_modules'
PROGRAM_FILES='package.json package-lock.json README.md vitest.config.js install.sh uninstall.sh'

home_dir=$(cd "$(dirname "$0")" && pwd -P)
rc_files=''
assume_yes=0
remove_files=0

die() { printf 'uninstall: %s\n' "$*" >&2; exit 1; }
info() { printf '%s\n' "$*"; }
add_rc() { rc_files="$rc_files
$1"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --shell)
      [ $# -ge 2 ] || die '--shell needs a value (bash or zsh)'
      case "$2" in
        zsh) add_rc "${ZDOTDIR:-$HOME}/.zshrc" ;;
        bash) add_rc "$HOME/.bashrc"; add_rc "$HOME/.bash_profile" ;;
        *) die "unsupported shell: $2" ;;
      esac
      shift 2 ;;
    --rc-file) [ $# -ge 2 ] || die '--rc-file needs a path'; add_rc "$2"; shift 2 ;;
    --rc-file=*) add_rc "${1#*=}"; shift ;;
    --remove-files) remove_files=1; shift ;;
    -y | --yes) assume_yes=1; shift ;;
    -h | --help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

if [ -z "$rc_files" ]; then
  add_rc "${ZDOTDIR:-$HOME}/.zshrc"
  add_rc "$HOME/.bashrc"
  add_rc "$HOME/.bash_profile"
fi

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
    die 'no terminal available to confirm; re-run with --yes'
  fi
  printf '%s [y/N] ' "$1"
  answer=''
  read -r answer <&3 || answer=''
  exec 3<&-
  case "$answer" in y | Y | yes | YES) return 0 ;; *) return 1 ;; esac
}

found=0
old_ifs=$IFS
IFS='
'
for rc in $rc_files; do
  IFS=$old_ifs
  [ -n "$rc" ] && [ -f "$rc" ] || continue
  grep -qxF "$MARKER_BEGIN" "$rc" || continue
  found=1
  if [ "$(grep -cxF "$MARKER_BEGIN" "$rc")" -ne "$(grep -cxF "$MARKER_END" "$rc" || true)" ]; then
    info "$rc: unbalanced git-workflow markers; leaving the file unchanged. Remove the block manually."
    continue
  fi
  info "Will remove this block from $rc:"
  awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" '$0==b{p=1} p{print "  - " $0} $0==e{p=0}' "$rc"
  confirm 'Proceed?' || { info "Skipped $rc."; continue; }

  backup=$(unique_backup "$rc")
  cp -p "$rc" "$backup"
  tmp=$(mktemp "${TMPDIR:-/tmp}/git-workflow-uninstall.XXXXXX")
  # Drop the block and the single blank line the installer put in front of it.
  awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" '
    $0 == b { skip = 1; held = 0; next }
    skip { if ($0 == e) skip = 0; next }
    { if (held) print ""; held = 0 }
    $0 == "" { held = 1; next }
    { print }
    END { if (held) print "" }
  ' "$rc" >"$tmp"
  # Write through the existing file so symlinks and permissions are preserved.
  cat "$tmp" >"$rc"
  rm -f "$tmp"
  info "Removed from $rc (backup: $backup)."
done
IFS=$old_ifs

if [ "$found" -eq 0 ]; then
  info 'git-workflow is not installed in any startup file; no startup file was changed.'
else
  info 'Open a new terminal (or run "unset -f git git-workflow") to stop using the workflow.'
fi

if [ "$remove_files" -eq 1 ]; then
  # Only delete from a directory that really is a git-workflow installation.
  [ -f "$home_dir/bin/git-workflow.js" ] && grep -q '"name": "git-workflow"' "$home_dir/package.json" 2>/dev/null ||
    die "$home_dir does not look like a git-workflow installation; no files were removed."
  info "Will delete the program files in $home_dir ($PROGRAM_DIRS $PROGRAM_FILES)."
  info "Kept: $home_dir/config and $home_dir/state"
  confirm 'Delete the program files?' || { info 'Program files kept.'; exit 0; }
  for name in $PROGRAM_DIRS $PROGRAM_FILES; do
    rm -rf "${home_dir:?}/$name"
  done
  info "Program files removed. Delete $home_dir yourself if you no longer need your configuration."
fi
