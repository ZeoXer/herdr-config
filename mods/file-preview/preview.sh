#!/bin/sh
# Preview a file in Herdr's file-preview popup: preview.sh <file>
f="${1:?usage: preview.sh <file>}"
case "$f" in /*) ;; *) f="$PWD/$f" ;; esac
[ -f "$f" ] || { echo "no such file: $f" >&2; exit 1; }
dir="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/preview-cache"
mkdir -p "$dir" && printf '%s' "$f" > "$dir/.open"
herdr-app do overlay.close >/dev/null 2>&1   # replace a preview that's already open
herdr-app do mod.open --name file-preview >/dev/null
