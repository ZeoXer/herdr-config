// Agent usage: a sidebar block showing how much of each agent's quota is left.
//
// Claude Code & Antigravity: each running agent's context window (and Claude's
// 5-hour / 7-day limits) from what claude-statusline.sh (this folder) saves
// to ~/.cache/herdr-agent-usage/<claude|agy>/ every time the status line
// redraws. Codex: its plan's rate-limit windows, from the newest session
// log in ~/.codex/sessions. Antigravity quota: `agy -p /usage --output-format json`
// (no model call, no tokens), per model group. Click an agent to go to it.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { agents, exec, home, readTextFile, run, theme, checking, watchFolder } from "herdr";

const POLL_MS = 10000;
const CODEX_POLL_MS = 60000;
// agy /usage takes ~2s and no tokens. Checked every AGY_TICK_MS; how often it actually runs
// depends on what the agy agents are doing (see agyDue).
const AGY_TICK_MS = 5000;
const AGY_WORKING_S = 20; // an agy agent is working: quota moves fast
const AGY_LIVE_S = 60; // agy agents running but idle
const AGY_IDLE_S = 180; // no agy agent
const AGY_SETTLED_S = 3; // an agy run (any, e.g. `agy -p` from Claude) stopped writing: check now
const AGY_ACTIVE_S = 15; // an agy run is still writing: check this often
const AGY_CONVERSATIONS = () => `${home()}/.gemini/antigravity-cli/conversations`;
const RECENT = 7 * 86400; // show a provider without a running agent if used this week

// Herdr's program table keys (programs.json), with the agent-reported app names as a fallback.
const PROVIDERS = {
  claude: { name: "Claude", icon: "icons/claude.svg", keys: ["claude", "claude-code"] },
  codex: { name: "Codex", icon: "icons/codex.svg", keys: ["codex"] },
  antigravity: { name: "Antigravity", icon: "icons/antigravity.svg", keys: ["antigravity", "agy"] },
};
function providerOf(a) {
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (p.keys.includes(a.program?.key) || p.keys.includes(a.app)) return id;
  }
  return null;
}

const CODEX_SCRIPT = `
d="$HOME/.codex/sessions"
[ -d "$d" ] || exit 0
find "$d" -name 'rollout-*.jsonl' -mtime -31 -print 2>/dev/null | xargs ls -t 2>/dev/null | head -5 | while read -r f; do
  l=$(grep '"rate_limits"' "$f" | tail -1)
  if [ -n "$l" ]; then printf '%s\\t%s\\n' "$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f")" "$l"; exit 0; fi
done
`;
const AGY_SCRIPT = `PATH="$HOME/.local/bin:$PATH"; command -v agy >/dev/null || exit 0; cd "$HOME" && BROWSER=false agy -p /usage --output-format json`;
const AGY_CONTEXT_PY = `
import glob, json, os, re, shutil, sqlite3, subprocess
locks = glob.glob(os.path.expanduser("~/.gemini/antigravity-cli/presence/*.lock"))
if not locks:
    print("{}")
    raise SystemExit(0)
lsof = shutil.which("lsof") or "/usr/sbin/lsof"
ps_bin = shutil.which("ps") or "/bin/ps"
r = subprocess.run([lsof, "-F", "pn"] + locks, capture_output=True, text=True)
pid_cid, pid = {}, None
for line in r.stdout.splitlines():
    if line.startswith("p"): pid = line[1:]
    elif line.startswith("n") and pid and line.endswith(".lock"):
        pid_cid[pid] = os.path.basename(line[1:])[:-5]
if not pid_cid:
    print("{}")
    raise SystemExit(0)
ps = subprocess.run([ps_bin, "eww", "-o", "pid=,command=", "-p", ",".join(pid_cid)], capture_output=True, text=True)
term_cid = {}
for line in ps.stdout.splitlines():
    parts = line.strip().split(None, 1)
    if not parts: continue
    m = re.search(r"\\bHC_TERMINAL_ID=(\\S+)", line)
    if m and parts[0] in pid_cid: term_cid[m.group(1)] = pid_cid[parts[0]]
def varint(buf, i):
    res, s = 0, 0
    while i < len(buf):
        b = buf[i]; i += 1
        res |= (b & 0x7f) << s
        if not (b & 0x80): return res, i
        s += 7
    return res, i
def pb(buf, d=0, md=3):
    i, out = 0, []
    while i < len(buf):
        try: tag, i = varint(buf, i)
        except Exception: return None
        fn, wt = tag >> 3, tag & 7
        if fn == 0 or wt > 5: return None
        if wt == 0: v, i = varint(buf, i); out.append((fn, "v", v))
        elif wt == 1: i += 8; out.append((fn, "f64", 0))
        elif wt == 2:
            ln, i = varint(buf, i)
            if i + ln > len(buf): return None
            v = buf[i:i+ln]; i += ln
            sub = pb(v, d + 1, md) if d < md and ln > 2 else None
            out.append((fn, "m" if sub else "b", sub or v))
        elif wt == 5: i += 4; out.append((fn, "f32", 0))
        else: return None
    return out if i == len(buf) else None
def win_size(slug):
    if slug and slug.startswith("claude-"): return 200000
    if slug and slug.startswith("gpt-"): return 131072
    return 1048576
out, cdir = {}, os.path.expanduser("~/.gemini/antigravity-cli/conversations")
for term, cid in term_cid.items():
    dbp = os.path.join(cdir, f"{cid}.db")
    if not os.path.exists(dbp): continue
    try:
        db = sqlite3.connect(f"file:{dbp}?mode=ro", uri=True, timeout=1.0)
        slug, tokens = None, None
        grow = db.execute("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1").fetchone()
        if grow:
            for fn, t, v in (pb(grow[0], 0, 2) or []):
                if fn == 3 and t == "m":
                    for sfn, st, sv in v:
                        if sfn == 28 and st == "b":
                            slug = sv.decode("utf-8", errors="ignore")
        for (meta,) in db.execute("SELECT metadata FROM steps WHERE step_type=15 ORDER BY idx DESC LIMIT 10"):
            for fn, t, v in (pb(meta, 0, 3) or []):
                if fn == 9 and isinstance(v, list):
                    vals = {k: val for k, _, val in v if isinstance(val, int)}
                    if 2 in vals or 5 in vals:
                        tokens = vals.get(2, 0) + vals.get(5, 0)
                        break
            if tokens is not None: break
        db.close()
    except Exception:
        continue
    if tokens is not None:
        sz = win_size(slug)
        used = round(min(100.0, max(0.0, tokens * 100.0 / sz)), 1)
        mtime = int(max(os.path.getmtime(p) for p in (dbp, dbp + "-wal") if os.path.exists(p)))
        out[term] = {
            "at": mtime, "terminal": term, "session_id": cid, "model": slug,
            "context": {"used_percentage": used, "remaining_percentage": round(max(0.0, 100.0 - used), 1), "input_tokens": tokens, "size": sz},
        }
print(json.dumps(out))
`;

const now = () => Math.floor(Date.now() / 1000);

function span(sec) {
  if (sec < 60) return "now";
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, "0")}`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24 ? `${h % 24}h` : ""}`;
}
const ago = (at) => (!at ? "" : now() - at < 60 ? "just now" : `${span(now() - at)} ago`);

function windowLabel(minutes) {
  if (!minutes) return "";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function parseJSON(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

const usedPct = (w) => Number(w?.used_percentage ?? w?.used_percent ?? 0);

// Merge rate-limit windows so an idle session omitting 5h or redrawing stale
// usage for the same reset window cannot erase or roll back fresher limits.
function mergeWindow(oldW, newW, t) {
  if (!newW) return oldW;
  if (!oldW) return newW;
  const oldR = oldW.resets_at ?? 0;
  const newR = newW.resets_at ?? 0;
  if (newR !== oldR) {
    if (newR > oldR || (oldR <= t && newR > t)) return newW;
    if (oldR > newR && oldR > t) return oldW;
    return newW;
  }
  return usedPct(newW) >= usedPct(oldW) ? newW : oldW;
}

function mergeAccountLimits(acc, rec, t) {
  if (!rec?.rate_limits) return acc;
  const merged = { ...(acc?.rate_limits ?? {}) };
  let changed = false;
  for (const [k, v] of Object.entries(rec.rate_limits)) {
    if (!v || typeof v !== "object") continue;
    const chosen = mergeWindow(merged[k], v, t);
    if (chosen !== merged[k]) changed = true;
    merged[k] = chosen;
  }
  const at = Math.max(acc?.at ?? 0, changed ? (rec.at ?? 0) : 0) || acc?.at || rec.at || null;
  return { at, rate_limits: merged };
}

// A window past its reset is full again, even if nobody has said so yet.
function remaining(w) {
  if (!w) return null;
  if (w.resets_at && w.resets_at <= now()) return { left: 100, resets: null };
  const used = usedPct(w);
  return { left: Math.max(0, Math.min(100, 100 - used)), resets: w.resets_at ?? null };
}

// Antigravity's buckets: { remaining_fraction, reset_time (ISO), window: "5h" | "weekly" }.
function agyRemaining(b) {
  const resets = b.reset_time ? Math.floor(Date.parse(b.reset_time) / 1000) : null;
  if (resets && resets <= now()) return { left: 100, resets: null };
  return { left: Math.max(0, Math.min(100, Number(b.remaining_fraction ?? 1) * 100)), resets };
}
const AGY_WINDOW = { "5h": "5h", weekly: "7d", daily: "1d" };
const agyGroupName = (name) => name.replace(/\s+models?$/i, "").replace(/ and /g, "/");

export default class AgentUsage extends View {
  init(_props, cx) {
    this.width = 240;
    this.claude = {}; // account ("" = ~/.claude, else CLAUDE_CONFIG_DIR's name) -> { at, label, rate_limits }
    this.sessions = {}; // terminal address -> statusline record
    this.codex = null; // { at, rate_limits }
    this.agy = null; // { at, groups }
    this.agyLast = 0; // seconds; last /usage started
    this.agySig = ""; // agy agents' status+seq at that time
    this.agyBusy = false;
    this.agyPaused = false; // stop polling after auth failure / timeout to avoid spamming browser login tabs
    this.agyError = null;
    this.agyCtxBusy = false;
    this.agyChange = 0; // seconds; last write by any agy run
    if (checking()) return;
    this.load(cx);
    this.loadCodex(cx);
    this.loadAgy(cx);
    cx.timer.every(POLL_MS, (cx) => this.load(cx));
    cx.timer.every(CODEX_POLL_MS, (cx) => this.loadCodex(cx));
    cx.timer.every(AGY_TICK_MS, (cx) => { if (this.agyDue()) this.loadAgy(cx); });
    this.watchAgy(cx);
  }

  dir(provider = "claude") {
    return `${home()}/.cache/herdr-agent-usage/${provider}`;
  }

  load(cx) {
    cx.spawn(async (cx) => {
      const t = now();
      // One _account[-<name>].json per Claude login (see claude-statusline.sh).
      const accounts = {};
      const ls = await exec("sh", ["-c", 'cd "$1" 2>/dev/null && ls _account*.json 2>/dev/null', "sh", this.dir("claude")], { timeout: 5000 }).catch(() => null);
      for (const f of (ls?.stdout ?? "").split("\n").map((x) => x.trim()).filter(Boolean)) {
        const acc = parseJSON(await readTextFile(`${this.dir("claude")}/${f}`).catch(() => null));
        if (!acc) continue;
        const key = f === "_account.json" ? "" : f.slice("_account-".length, -".json".length);
        accounts[key] = acc;
      }
      const sessions = { ...this.sessions };
      const seen = new Set();
      const liveAgy = [];
      for (const a of agents()) {
        if (a.address.includes("/")) continue;
        seen.add(a.address);
        const p = providerOf(a);
        const cacheDir = p === "claude" ? "claude" : p === "antigravity" ? "agy" : null;
        if (!cacheDir) continue;
        if (p === "antigravity") liveAgy.push(a);
        const rec = parseJSON(await readTextFile(`${this.dir(cacheDir)}/${a.address}.json`).catch(() => null));
        if (!rec) continue;
        if (!sessions[a.address] || rec.at >= (sessions[a.address].at ?? 0)) sessions[a.address] = rec;
        if (p === "claude") {
          const k = rec.account ?? "";
          accounts[k] = { ...(accounts[k] ?? {}), ...mergeAccountLimits(accounts[k], rec, t) };
        }
      }
      for (const k of Object.keys(sessions)) {
        if (!seen.has(k)) delete sessions[k];
      }
      this.claude = accounts;
      this.sessions = sessions;
      cx.notify();

      const needDb = liveAgy.some((a) => {
        const rec = sessions[a.address];
        return !rec || this.agyChange > rec.at || (a.status === "working" && t - rec.at >= 5);
      });
      if (needDb && !this.agyCtxBusy) {
        this.agyCtxBusy = true;
        try {
          const r = await exec("python3", ["-c", AGY_CONTEXT_PY], { timeout: 5000 });
          const fromDb = parseJSON(r.stdout.trim());
          if (fromDb && typeof fromDb === "object") {
            let updated = false;
            for (const [addr, rec] of Object.entries(fromDb)) {
              if (!this.sessions[addr] || (rec?.at ?? 0) > (this.sessions[addr]?.at ?? 0)) {
                this.sessions[addr] = rec;
                updated = true;
              }
            }
            if (updated) cx.notify();
          }
        } catch {
          // Ignore fallback errors; statusLine cache may still populate later.
        } finally {
          this.agyCtxBusy = false;
        }
      }
    });
  }

  loadCodex(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", CODEX_SCRIPT], { timeout: 10000 });
        const line = r.stdout.trim();
        if (!line) { this.codex = null; cx.notify(); return; }
        const tab = line.indexOf("\t");
        const ev = parseJSON(line.slice(tab + 1));
        const rl = ev?.payload?.rate_limits ?? ev?.rate_limits;
        this.codex = rl ? { at: Number(line.slice(0, tab)) || null, rate_limits: rl } : null;
      } catch {
        this.codex = null;
      }
      cx.notify();
    });
  }

  // agy runs that aren't Herdr agents (Claude calling `agy -p` from its shell) still write their
  // conversation here; /usage itself doesn't, so this can't trigger itself.
  watchAgy(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          const changed = await watchFolder(AGY_CONVERSATIONS());
          if (changed.length) {
            this.agyChange = now();
            this.load(cx);
          }
        } catch {
          return; // no agy folder (or no watch slots): the timer pace still applies
        }
      }
    });
  }

  agySignature() {
    return agents().filter((a) => providerOf(a) === "antigravity").map((a) => `${a.address}:${a.status}:${a.seq}`).join(",");
  }

  // Poll right after an agy agent changes (a turn ended, one started or quit), else on a
  // pace that follows how busy they are. If a previous poll failed or timed out (e.g. expired
  // Google OAuth), stay paused until an actual agy conversation writes again or the user retries.
  agyDue() {
    if (this.agyBusy) return false;
    if (this.agyPaused) {
      return this.agyChange > this.agyLast && now() - this.agyChange >= AGY_SETTLED_S;
    }
    const live = agents().filter((a) => providerOf(a) === "antigravity");
    const since = now() - this.agyLast;
    if (this.agySignature() !== this.agySig) return since >= 3;
    if (this.agyChange > this.agyLast) {
      return now() - this.agyChange >= AGY_SETTLED_S || since >= AGY_ACTIVE_S;
    }
    if (live.some((a) => a.status === "working")) return since >= AGY_WORKING_S;
    return since >= (live.length ? AGY_LIVE_S : AGY_IDLE_S);
  }

  loadAgy(cx) {
    this.agyLast = now();
    this.agySig = this.agySignature();
    this.agyBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", AGY_SCRIPT], { timeout: 30000 });
        const groups = parseJSON(r.stdout.trim())?.command?.data?.groups;
        if (Array.isArray(groups)) {
          this.agy = { at: now(), groups };
          this.agyPaused = false;
          this.agyError = null;
        } else {
          const err = (r.stderr || r.stdout).trim().split("\n")[0] || "agy /usage failed";
          this.agyPaused = true;
          this.agyError = err;
          if (!this.agy) this.agy = { at: null, groups: [], error: err };
        }
      } catch (e) {
        const err = String(e?.message ?? e);
        this.agyPaused = true;
        this.agyError = /timed?\s*out/i.test(err) ? "timed out (agy login expired?)" : err;
        if (!this.agy) this.agy = { at: null, groups: [], error: this.agyError };
      }
      this.agyBusy = false;
      cx.notify();
    });
  }

  // Remaining-% colour: plenty, getting low, nearly out.
  tone(left) {
    const t = theme();
    return left > 50 ? t.ansi2 : left > 20 ? t.ansi3 : t.ansi1;
  }

  icon(path, size) {
    return image(path).w(size).h(size).flex_none();
  }

  // The agent's own icon, as the agents list draws it.
  programIcon(p, size) {
    const t = theme();
    if (!p?.icon) return div().w(size).h(size).flex_none();
    return p.tint ? svg(p.icon).size(size).flex_none().text_color(p.color ?? t.foreground) : this.icon(p.icon, size);
  }

  bar(left) {
    const t = theme();
    return div().flex_1().h(6).rounded(3).bg(t.raised).overflow_hidden()
      .child(div().h_full().rounded(3).w(`${Math.round(left)}%`).bg(this.tone(left)));
  }

  limitRow(id, label, r) {
    const t = theme();
    if (!r) return null;
    const narrow = this.width < 160;
    return h_flex().id(id).gap(6).items_center().text_size(13)
      .child(div().w(narrow ? 22 : 28).text_color(t.muted).child(label))
      .when(!narrow, (el) => el.child(this.bar(r.left)))
      .child(div().w(44).text_right().text_color(this.tone(r.left)).font_semibold().child(`${Math.round(r.left)}%`))
      .when(!narrow, (el) => el.child(div().w(52).text_right().text_color(t.dim).child(r.resets ? span(r.resets - now()) : "")));
  }

  heading(id, text, right) {
    const t = theme();
    const p = PROVIDERS[id];
    return h_flex().gap(6).items_center().pt(4)
      .child(this.icon(p.icon, 17))
      .when(this.width >= 160, (el) => el
        .child(div().flex_1().truncate().text_size(13).font_semibold().text_color(t.foreground).child(text))
        .child(div().text_size(12).text_color(t.dim).child(right ?? "")));
  }

  subheading(text) {
    return div().text_size(12).text_color(theme().muted).pt(2).child(text);
  }

  // The agents under a provider, folded away behind a toggle (remembered per provider).
  agentList(id, live, recFor) {
    if (!live.length) return [];
    const t = theme();
    const key = `agent-usage.open.${id}`;
    const open = localStorage.getItem(key) === "1";
    const toggle = h_flex().id(`fold-${id}`).gap(6).items_center().text_size(12).text_color(t.dim).px(4).py(1).rounded(4)
      .hover((s) => s.bg(t.hover).text_color(t.muted))
      .on_click((_e, cx) => { localStorage.setItem(key, open ? "0" : "1"); cx.notify(); })
      .child(div().w(10).child(open ? "▾" : "▸"))
      .child(div().child(id === "claude" || id === "antigravity" ? `${live.length} agents · context left` : `${live.length} agents`));
    return [toggle, ...(open ? live.map((a) => this.agentRow(a, recFor(a))) : [])];
  }

  hint(text) {
    return div().text_size(12).text_color(theme().dim).child(text);
  }

  // One running agent: its icon with a status dot, where it is, and how much context it has left.
  agentRow(a, rec) {
    const t = theme();
    const color = t[a.status] ?? t.idle;
    const fresh = rec && now() - rec.at < 24 * 3600;
    const left = fresh ? rec.context?.remaining_percentage : null;
    const name = a.pane_name || `${a.space_name} · ${a.tab_name}`;
    return h_flex().id(`a-${a.address}`).gap(7).items_center().text_size(13).px(4).py(2).rounded(4)
      .when(a.focused, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click(() => run("agent.focus", { terminal: a.address }))
      .child(div().relative().w(16).h(16).flex_none()
        .child(this.programIcon(a.program, 16))
        .child(div().absolute().right(-2).bottom(-2).w(7).h(7).rounded(4).bg(color).border(1).border_color(t.chrome)))
      .when(this.width >= 160, (el) => el.child(div().flex_1().truncate().text_color(t.muted).child(name)))
      .when(left != null, (el) => el.child(div().text_right().text_color(this.tone(left)).child(this.width >= 160 ? `${Math.round(left)}% left` : `${Math.round(left)}%`)));
  }

  claudeSection(live) {
    // Default account first, then the others by name; only those with limits.
    const accts = Object.entries(this.claude ?? {})
      .filter(([, a]) => a?.rate_limits)
      .sort(([a], [b]) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
    if (!accts.length && !live.length) return null;
    const rows = [];
    for (const [k, acc] of accts) {
      const rl = acc.rate_limits;
      const id = k || "default";
      if (accts.length > 1) {
        rows.push(h_flex().gap(6).items_center()
          .child(div().flex_1().truncate().child(this.subheading(acc.label || k || "default")))
          .when(this.width >= 160, (el) => el.child(div().text_size(12).text_color(theme().dim).pt(2).child(ago(acc.at)))));
      }
      rows.push(this.limitRow(`c-${id}-5h`, "5h", remaining(rl.five_hour)));
      rows.push(this.limitRow(`c-${id}-7d`, "7d", remaining(rl.seven_day)));
      if (rl.spend_limit) rows.push(this.limitRow(`c-${id}-spend`, "$", remaining(rl.spend_limit)));
    }
    if (!accts.length) rows.push(this.hint("Waiting for Claude Code's status line…"));
    const latest = Math.max(0, ...accts.map(([, a]) => a.at ?? 0)) || null;
    return v_flex().gap(4)
      .child(this.heading("claude", "Claude", accts.length > 1 ? "" : ago(latest)))
      .children(rows.filter(Boolean))
      .children(this.agentList("claude", live, (a) => this.sessions[a.address]));
  }

  codexSection(live) {
    const rl = this.codex?.rate_limits;
    const recent = this.codex?.at && now() - this.codex.at < RECENT;
    if (!live.length && !recent) return null;
    const rows = [];
    for (const [key, w] of [["primary", rl?.primary], ["secondary", rl?.secondary]]) {
      if (!w) continue;
      rows.push(this.limitRow(`x-${key}`, windowLabel(w.window_minutes) || key[0], remaining(w)));
    }
    if (!rows.length) rows.push(this.hint("No rate-limit data yet"));
    const plan = rl?.plan_type ? ` · ${rl.plan_type}` : "";
    return v_flex().gap(4)
      .child(this.heading("codex", `Codex${plan}`, ago(this.codex?.at)))
      .children(rows)
      .children(this.agentList("codex", live, () => null));
  }

  agySection(live) {
    const groups = this.agy?.groups ?? [];
    // Without a running agy agent, show it only once some quota has been used.
    const used = groups.some((g) => (g.buckets ?? []).some((b) => agyRemaining(b).left < 100));
    if (!live.length && !used) return null;
    const blocks = [];
    for (const [gi, g] of groups.entries()) {
      const buckets = [...(g.buckets ?? [])].sort((a, b) => (a.window === "5h" ? -1 : b.window === "5h" ? 1 : 0));
      if (groups.length > 1) blocks.push(this.subheading(agyGroupName(g.name ?? "")));
      for (const [bi, b] of buckets.entries()) {
        blocks.push(this.limitRow(`g-${gi}-${bi}`, AGY_WINDOW[b.window] ?? b.window ?? "?", agyRemaining(b)));
      }
    }
    if (this.agyPaused) {
      const t = theme();
      blocks.push(
        h_flex().id("agy-retry").gap(4).items_center().text_size(12).text_color(t.dim).px(4).py(1).rounded(4)
          .hover((s) => s.bg(t.hover).text_color(t.muted))
          .on_click((_e, cx) => {
            this.agyPaused = false;
            this.agyError = null;
            this.loadAgy(cx);
            cx.notify();
          })
          .child(`Paused (${this.agyError || "check agy login"}) · Retry`)
      );
    } else if (!blocks.length) {
      blocks.push(this.hint(this.agy?.error || "Checking agy /usage…"));
    }
    return v_flex().gap(4)
      .child(this.heading("antigravity", "Antigravity", ago(this.agy?.at)))
      .children(blocks)
      .children(this.agentList("antigravity", live, (a) => this.sessions[a.address]));
  }

  render(cx) {
    const t = theme();
    const all = agents();
    const live = (id) => all.filter((a) => providerOf(a) === id);
    const sections = [
      this.claudeSection(live("claude")),
      this.codexSection(live("codex")),
      this.agySection(live("antigravity")),
    ].filter(Boolean);
    // Header matches the shipped Agents list's (same paddings, size and weight).
    return v_flex().id("root").size_full().bg(t.chrome).border_t(1).border_color(t.border)
      .on_size_change((size, cx) => { if (size.width !== this.width) { this.width = size.width; cx.notify(); } })
      .child(h_flex().px(16).h(41).pt(14).pb(5).flex_none().items_center()
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child(this.width < 160 ? "Usage" : "Usage Left")))
      // Scrollbar only while the pointer is over the panel, so it goes as soon as you leave.
      .child(div().relative().flex_1().min_h(0)
        .child(v_flex().id("usage-scroll").size_full().px(16).pt(4).pb(10).gap(10).overflow_y_scroll()
          .children(sections.length ? sections : [this.hint("No Claude, Codex or Antigravity agents running")]))
        .child(Scrollbar.vertical("usage-scroll").mode("hover").absolute().inset_0()));
  }
}
