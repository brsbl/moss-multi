#!/bin/sh
# Runs `moss-multi notes watch <folder>` for the launchd agent (app.moss-multi.notes.plist), with the server and agent
# key from an env file only its owner can read. Exit 78 (a bad env file) is not worth restarting for.
#   moss-multi-notes.sh <env file> <notes folder, or a file holding its path on its first line>
# A file holding the path takes any folder name, as no quoting or escaping is needed.
# MOSS_MULTI_CLI (default ~/.local/lib/moss-multi/moss-multi.mjs) and MOSS_MULTI_NODE (default node) override paths.
set -eu
if [ "$#" -ne 2 ]; then
  echo "usage: moss-multi-notes.sh <env file> <notes folder | folder file>" >&2
  exit 64
fi
env_file=$1
folder=$2
if [ -f "$folder" ]; then
  IFS= read -r folder < "$2" || [ -n "$folder" ]
fi
case "$env_file" in /*) ;; *) env_file=./$env_file ;; esac
if [ ! -f "$env_file" ]; then
  echo "moss-multi-notes: no env file at $env_file" >&2
  exit 78
fi
mode=$(stat -c %a "$env_file" 2>/dev/null || stat -f %Lp "$env_file")
case "$mode" in
  600 | 400) ;;
  *)
    echo "moss-multi-notes: $env_file holds the agent key but has mode $mode; chmod 600 it" >&2
    exit 78
    ;;
esac
set -a
. "$env_file"
set +a
MOSS_MULTI_NO_OPEN=1
export MOSS_MULTI_NO_OPEN
exec "${MOSS_MULTI_NODE:-node}" "${MOSS_MULTI_CLI:-$HOME/.local/lib/moss-multi/moss-multi.mjs}" notes watch "$folder"
