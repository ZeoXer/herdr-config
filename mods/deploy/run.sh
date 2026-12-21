#!/usr/bin/env bash
# Runs one deploy for the deploy mod, in its own tab, so the output is live.
#
#   run.sh <repo> <workdir> <name> <include_local 0|1> <pull 0|1> <url> <command> [check]
#
# repo:          the git repo root ("" if the folder isn't a git repo)
# workdir:       where the command runs
# include_local: 1 deploys uncommitted changes too; 0 stashes them first and
#                puts them back afterwards, whether the deploy worked or not
# pull:          1 runs git pull --ff-only first (changes are stashed around it)
# url:           shown in the final notification ("" to use the last URL printed)
# check:         this is a dry run: say "checked", not "deployed"
#
# It never resolves a conflict: if putting the changes back conflicts, it stops
# and leaves them in git stash, and says so.
set -u

repo=$1 dir=$2 name=$3 include=$4 pull=$5 url=$6 cmd=$7 mode=${8:-deploy}
verb=部署; [ "$mode" = check ] && verb=檢查
stashed=0 # 1: our stash is waiting to be put back
log="$(mktemp "${TMPDIR:-/tmp}/herdr-deploy.XXXXXX")"

say()  { printf '\n\033[1;36m▸ %s\033[0m\n' "$*"; }
ok()   { printf '\n\033[1;32m✓ %s\033[0m\n' "$*"; }
bad()  { printf '\n\033[1;31m✗ %s\033[0m\n' "$*"; }

notify() { # title body
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' -e 'display notification (item 2 of argv) with title (item 1 of argv)' -e 'end run' "$1" "$2" >/dev/null 2>&1
  elif command -v notify-send >/dev/null 2>&1; then
    notify-send "$1" "$2" >/dev/null 2>&1
  fi
}

finish() { # exit code
  rm -f "$log"
  printf '\n\033[2m按 Enter 關閉這個分頁\033[0m'
  read -r _
  exit "$1"
}

# Puts the stash back. Returns 1 (and keeps the stash) on a conflict.
restore() {
  [ "$stashed" = 1 ] || return 0
  say "放回本機修改"
  if git -C "$repo" stash pop; then
    stashed=0
    return 0
  fi
  stashed=2
  bad "放回本機修改時有衝突。改動還在 git stash 最上面那一筆（stash@{0}），檔案裡有衝突標記的地方要手動處理。"
  return 1
}

stop() { # message
  bad "$1"
  restore
  notify "沒有${verb}：$name" "$1"
  finish 1
}

trap 'printf "\n"; stop "中斷了。"' INT TERM

printf '\033[1m%s %s\033[0m\n\033[2m%s\n$ %s\033[0m\n' "$verb" "$name" "$dir" "$cmd"

if [ -n "$repo" ]; then
  printf '\033[2m%s @ %s\033[0m\n' "$(git -C "$repo" branch --show-current)" "$(git -C "$repo" rev-parse --short HEAD)"
  dirty="$(git -C "$repo" status --porcelain)"
  if [ -n "$dirty" ] && { [ "$include" = 0 ] || [ "$pull" = 1 ]; }; then
    say "暫存本機修改（$(printf '%s\n' "$dirty" | wc -l | tr -d ' ') 個檔案）"
    git -C "$repo" stash push -u -m "herdr deploy $(date +%F-%H%M)" || stop "暫存本機修改失敗，沒有${verb}。"
    stashed=1
  fi

  if [ "$pull" = 1 ]; then
    say "拉最新：git pull --ff-only"
    git -C "$repo" pull --ff-only || stop "拉不下來（可能本機有沒推上去的 commit、和遠端分岔了），沒有${verb}。"
  fi

  if [ "$include" = 1 ] && [ "$stashed" = 1 ]; then
    restore || { notify "沒有${verb}：$name" "放回本機修改時有衝突"; finish 1; }
  fi
  printf '\033[2m%s的版本：%s%s\033[0m\n' "$verb" "$(git -C "$repo" rev-parse --short HEAD)" \
    "$([ -n "$(git -C "$repo" status --porcelain)" ] && echo "，含本機修改")"
fi

say "執行：$cmd"
(cd "$dir" && bash -c "$cmd") 2>&1 | tee "$log"
code=${PIPESTATUS[0]}

restore
kept=$?

shown="$url"
[ -n "$shown" ] || shown="$(grep -oE 'https://[^][ )"'"'"'<>]+' "$log" | tail -1)"

[ "$kept" = 0 ] || printf '\n\033[33m本機修改沒放回去，見上面。\033[0m\n'
if [ "$code" = 0 ]; then
  if [ "$mode" = check ]; then ok "檢查通過，沒有部署"; notify "檢查通過：$name" "沒有部署"; finish 0; fi
  ok "部署完成${shown:+：$shown}"
  notify "部署完成：$name" "${shown:-$cmd}"
  finish 0
fi
bad "${verb}失敗（結束代碼 $code），往上看是哪一步。"
notify "${verb}失敗：$name" "結束代碼 $code"
finish "$code"
