#!/bin/sh
# Claude Code / Antigravity CLI status line that also feeds the agent-usage mod.
#
# Both CLIs hand their status line a JSON blob with this session's context window
# (and for Claude Code, the subscription's 5-hour and 7-day rate limits).
# This saves it to ~/.cache/herdr-agent-usage/<claude|agy>/<terminal>.json, keyed
# by the Herdr terminal (HC_TERMINAL_ID), so the mod can show each agent's
# context and Claude's remaining limits.
#
# Install:
#   ~/.claude/settings.json:
#     "statusLine": { "type": "command", "command": "sh <repo>/mods/agent-usage/claude-statusline.sh" }
#   ~/.gemini/antigravity-cli/settings.json:
#     "statusLine": { "type": "command", "command": "sh <repo>/mods/agent-usage/claude-statusline.sh --provider agy", "stack_with_default": true }
# To keep your own status line too, set AGENT_USAGE_NEXT to its command:
# it gets the same input and its output is printed instead of ours.

provider="${AGENT_USAGE_PROVIDER:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --provider) provider="${2:-}"; shift 2 ;;
    --provider=*) provider="${1#--provider=}"; shift ;;
    *) shift ;;
  esac
done

input="$(cat)"
# Windows' python3 is often the Store stub that runs nothing; fall back to python.
py=python3
python3 -c '' >/dev/null 2>&1 || py=python
printf '%s' "$input" | PYTHONIOENCODING=utf-8 CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-}" HC_TERMINAL_ID="${HC_TERMINAL_ID:-}" AGENT_USAGE_PROVIDER="$provider" AGENT_USAGE_QUIET="${AGENT_USAGE_QUIET:-}" "$py" -c '
import json, os, sys, time, tempfile
try:
    d = json.loads(sys.stdin.read() or "{}")
except Exception:
    d = {}
provider = os.environ.get("AGENT_USAGE_PROVIDER") or ("agy" if d.get("product") == "antigravity" else "claude")
base = os.path.join(os.path.expanduser("~"), ".cache", "herdr-agent-usage", provider)
os.makedirs(base, exist_ok=True)
now = int(time.time())
term = os.environ.get("HC_TERMINAL_ID") or ""
sid = d.get("session_id") or d.get("conversation_id") or ""
ctx = d.get("context_window") or {}
raw_model = d.get("model")
model_name = raw_model.get("display_name") or raw_model.get("id") if isinstance(raw_model, dict) else (raw_model if isinstance(raw_model, str) else None)
rec = {
    "at": now,
    "terminal": term,
    "session_id": sid,
    "cwd": (d.get("workspace") or {}).get("current_dir") or d.get("cwd"),
    "model": model_name,
    "context": {
        "used_percentage": ctx.get("used_percentage"),
        "remaining_percentage": ctx.get("remaining_percentage"),
        "input_tokens": ctx.get("total_input_tokens"),
        "size": ctx.get("context_window_size"),
    },
    "rate_limits": d.get("rate_limits"),
    "cost_usd": (d.get("cost") or {}).get("total_cost_usd"),
}
def load_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return None
def save(name, obj):
    fd, tmp = tempfile.mkstemp(dir=base, prefix=".tmp-")
    with os.fdopen(fd, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, os.path.join(base, name))
def used_pct(w):
    v = w.get("used_percentage")
    if v is None:
        v = w.get("used_percent")
    return float(v) if isinstance(v, (int, float)) else 0.0
def merge_window(old_w, new_w):
    if not isinstance(new_w, dict):
        return old_w, False
    if not isinstance(old_w, dict):
        return new_w, True
    old_r = old_w.get("resets_at") or 0
    new_r = new_w.get("resets_at") or 0
    if new_r != old_r:
        if new_r > old_r or (old_r <= now < new_r):
            return new_w, True
        if old_r > new_r and old_r > now:
            return old_w, False
        return new_w, True
    if used_pct(new_w) >= used_pct(old_w):
        return new_w, True
    return old_w, False
# One Claude account per config dir (CLAUDE_CONFIG_DIR, e.g. a second login via an alias).
cfg = os.environ.get("CLAUDE_CONFIG_DIR") or ""
acct = "" if not cfg or os.path.realpath(os.path.expanduser(cfg)) == os.path.realpath(os.path.expanduser("~/.claude")) else os.path.basename(os.path.normpath(cfg)).lstrip(".")
acct_file = "_account.json" if not acct else "_account-" + acct + ".json"
def acct_label():
    meta = load_json(os.path.join(os.path.expanduser(cfg), ".claude.json") if acct else os.path.expanduser("~/.claude.json")) or {}
    o = meta.get("oauthAccount") or {}
    return o.get("displayName") or o.get("organizationName") or acct or None
if provider == "claude":
    rec["account"] = acct
key = term or ("s-" + sid[:12] if sid else "")
if key:
    save(key + ".json", rec)
if provider == "claude" and isinstance(rec["rate_limits"], dict) and rec["rate_limits"]:
    prev = load_json(os.path.join(base, acct_file)) or {}
    merged = dict(prev.get("rate_limits") or {})
    updated = False
    for wk, wv in rec["rate_limits"].items():
        if not isinstance(wv, dict):
            continue
        chosen, changed = merge_window(merged.get(wk), wv)
        merged[wk] = chosen
        updated = updated or changed
    acc_at = now if (updated or not prev.get("at")) else prev["at"]
    save(acct_file, {"at": acc_at, "account": acct, "label": acct_label(), "rate_limits": merged})
# Forget terminals not heard from in two days.
for n in os.listdir(base):
    p = os.path.join(base, n)
    try:
        if n.endswith(".json") and not n.startswith("_") and now - os.path.getmtime(p) > 172800:
            os.remove(p)
    except OSError:
        pass
if os.environ.get("AGENT_USAGE_QUIET") == "1":
    sys.exit(0)
def pct(x):
    return "%d%%" % round(x) if isinstance(x, (int, float)) else "?"
if provider == "agy":
    if ctx.get("used_percentage") is not None:
        print("ctx " + pct(ctx["used_percentage"]))
    sys.exit(0)
parts = [rec["model"] or "Claude"]
if ctx.get("used_percentage") is not None:
    parts.append("ctx " + pct(ctx["used_percentage"]))
rl = rec["rate_limits"] or {}
for k, label in (("five_hour", "5h"), ("seven_day", "7d")):
    if rl.get(k):
        parts.append(label + " " + pct(rl[k].get("used_percentage")))
print(" · ".join(parts))
' 2>/dev/null > "${TMPDIR:-/tmp}/agent-usage-line.$$" || true
if [ -n "${AGENT_USAGE_NEXT:-}" ]; then
  printf '%s' "$input" | sh -c "$AGENT_USAGE_NEXT"
else
  cat "${TMPDIR:-/tmp}/agent-usage-line.$$"
fi
rm -f "${TMPDIR:-/tmp}/agent-usage-line.$$"
