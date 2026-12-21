// Jira: a big popup (⌘⇧J) to read and work on Jira issues without leaving Herdr.
// The list on the left (mine, everyone's, one project), the issue on the right;
// S status · C comment · A assignee · P priority · D due · N new issue or subtask.
// ↵ picks Claude, Codex or Antigravity and opens it in a new tab with the issue as its first message and moves the
// issue to 進行中. Nothing here deletes anything in Jira.
//
// Sign-in is auth.mjs (web authorization or an API token, in the Keychain); accounts
// and each project's folder are in ~/.config/herdr-app/jira.json.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, TextView, ScrollHandle } from "gpui-base";
import { randomUUID } from "crypto";
import { exec, run, theme, props, appHome, closeOverlay, openOverlay, notify, home, spaces, panes, focused, window, checking, readTextFile, writeTextFile, pickFolder } from "herdr";
import { CONFIG, call, helper, signIn, cancelSignIn, forget } from "./api.js";
import { adfToMarkdown, textToAdf, parseDue, addDays, isoDate, shortDate, ago, branchName, aiTask, startTransition, requiredFields } from "./text.js";

// "?" shows this mod's keys in help-plus; Esc there comes back here.
const isHelpKey = (e) => e.key === "?" || (e.key === "/" && e.modifiers.shift && !e.modifiers.platform && !e.modifiers.control);
function showKeys(name, back) {
  openOverlay({ mod: "help-plus", kind: "dialog", width: 760, height: 0.86, props: { mod: name, back } });
  if (back) closeOverlay(props().overlay);
}

const LIST = 420;
const RECENT = "14d"; // how long finished issues stay in the list
const FIELDS = ["summary", "status", "priority", "duedate", "assignee", "issuetype", "parent", "project", "updated"];
const DETAIL = [...FIELDS, "description", "reporter", "created", "subtasks", "labels"];
const GROUPS = [["indeterminate", "進行中"], ["new", "待辦"], ["done", "完成"]];
const MINE = { id: "mine", label: "我的" };
const ALL = { id: "all", label: "全部" };
// Herdr adds the first message as the last argument; agy only takes one after -i.
const AIS = [
  { id: "claude", name: "Claude", icon: "icons/claude.svg", argv: ["claude"] },
  { id: "codex", name: "Codex", icon: "icons/codex.svg", argv: ["codex", "--no-daemon"] },
  { id: "agy", name: "Antigravity", icon: "icons/antigravity.svg", argv: ["agy", "-i"] },
];

// One Claude row per login on this machine. The default one clears CLAUDE_CONFIG_DIR,
// in case Herdr itself was started with it.
async function claudes() {
  const [claude] = AIS;
  const r = await exec("node", [`${appHome()}/mods/jira/claude-accounts.mjs`], { timeout: 8000 }).catch(() => null);
  let found = [];
  try { found = JSON.parse(r.stdout); } catch {}
  if (found.length < 2 && !found[0]?.dir) return [claude];
  return found.map((a) => ({
    ...claude, id: a.dir ? `claude:${a.dir.split("/").pop()}` : "claude", name: `Claude · ${a.name}`, sub: a.email,
    argv: ["env", ...(a.dir ? [`CLAUDE_CONFIG_DIR=${a.dir}`] : ["-u", "CLAUDE_CONFIG_DIR"]), ...claude.argv],
  }));
}
const TOKEN_PAGE = "https://id.atlassian.com/manage-profile/security/api-tokens";
const APPS_PAGE = "https://developer.atlassian.com/console/myapps/";
const CALLBACK = "http://localhost:47823/callback";

// Kept across openings (module scope lives while this source version does), so the
// popup shows the last data at once and refreshes behind it.
const cache = { account: null, tab: null, key: null, lists: {}, details: {}, projects: null, patches: {} };

function resetCache(account) {
  Object.assign(cache, { account, tab: null, key: null, lists: {}, details: {}, projects: null, patches: {} });
}

const expand = (p) => (p.startsWith("~/") ? home() + p.slice(1) : p);
const short = (p) => (p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p);
const inside = (dir, folder) => !!dir && (dir === folder || dir.startsWith(folder + "/"));
const message = (e) => String(e?.message ?? e);

export default class Jira extends View {
  init(_props, cx) {
    this.stage = "boot"; // boot | login | main
    this.accounts = [];
    this.account = null;
    this.config = {};
    this.tab = MINE;
    this.issues = null; // null until the first load
    this.more = false;
    this.key = null; // the selected issue
    this.filter = "";
    this.showDone = false;
    this.error = "";
    this.message = null; // { text, level }
    this.loading = false;
    this.busy = null; // what is being saved
    this.panel = null; // what covers the right side, see open*()
    this.login = null;
    this.field = null; // the text field with the keyboard
    this.scroll = ScrollHandle.new();
    this.pickScroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.search = this.textInput({ placeholder: "篩選單號、標題、負責人…" });
    this.search.on("change", (_e, cx) => { this.filter = this.search.value(); this.keepSelection(cx); cx.notify(); });
    this.search.on("submit", (_e, cx) => this.leaveField(cx));
    this.handle.focus();
    cx.timer.after(300, () => { if (!this.field) this.handle.focus(); });
    if (checking()) { this.stage = "login"; this.startLogin(); return; }
    cx.spawn(async (cx) => {
      await this.boot(cx);
      cx.notify();
    });
    cx.timer.every(60000, (cx) => {
      if (this.stage === "main" && !this.panel && !this.busy && window()?.visible) this.load(cx);
    });
  }

  // ---- text fields -----------------------------------------------------------

  watch(state) {
    state.on("focus", () => { this.field = state; });
    state.on("blur", () => { if (this.field === state) this.field = null; });
    return state;
  }

  textInput(options) {
    return this.watch(InputState.new(options));
  }

  focusField(state, cx) {
    this.field = state;
    state.focus();
    cx.timer.after(60, () => { if (this.field === state) state.focus(); });
  }

  // Back to the list's keys. The ↵ that ended a field must not also start an AI.
  leaveField(cx) {
    this.leftAt = Date.now();
    this.field = null;
    this.handle.focus();
    cx.notify();
  }

  // ---- config and accounts -----------------------------------------------------

  async readConfig() {
    this.configText = await readTextFile(CONFIG());
    this.config = this.configText == null ? {} : JSON.parse(this.configText);
    this.accounts = this.config.accounts ?? [];
  }

  async saveConfig(change) {
    await this.readConfig();
    change(this.config);
    const text = JSON.stringify(this.config, null, 2) + "\n";
    await writeTextFile(CONFIG(), text, this.configText);
    this.configText = text;
  }

  async boot(cx) {
    try {
      await this.readConfig();
    } catch (e) {
      this.stage = "login";
      this.startLogin();
      this.login.error = `${short(CONFIG())} 讀不懂：${message(e)}`;
      return;
    }
    const account = this.accounts.find((a) => a.id === this.config.active) ?? this.accounts[0];
    if (!account) {
      this.stage = "login";
      this.startLogin();
      return;
    }
    this.use(account, cx);
  }

  use(account, cx) {
    if (cache.account !== account.id) resetCache(account.id);
    this.account = account;
    this.stage = "main";
    this.login = null;
    this.panel = null;
    this.error = "";
    this.message = null;
    this.tab = cache.tab ?? this.tabs()[0];
    this.issues = cache.lists[this.tab.id]?.issues ?? null;
    this.more = cache.lists[this.tab.id]?.more ?? false;
    this.key = cache.key;
    this.handle.focus();
    this.keepSelection(cx);
    this.load(cx);
    this.loadProjects(cx);
  }

  jira(method, path, body) {
    return call(this.account, method, path, body);
  }

  // ---- sign-in -------------------------------------------------------------------

  startLogin() {
    this.login = { method: null, error: "", busy: false, client: false };
    this.panel = null;
  }

  chooseLogin(method, cx) {
    const l = this.login;
    Object.assign(l, { method, error: "" });
    l.site = this.textInput({ placeholder: "your-team.atlassian.net", value: this.config.site ?? "" });
    if (method === "token") {
      l.email = this.textInput({ placeholder: "登入 Atlassian 的 Email" });
      l.token = this.textInput({ placeholder: "貼上 API token" });
      l.token.set_masked(true);
      l.fields = [l.site, l.email, l.token];
    } else {
      l.clientId = this.textInput({ placeholder: "Client ID" });
      l.clientSecret = this.textInput({ placeholder: "Secret" });
      l.clientSecret.set_masked(true);
      l.fields = [l.site];
      cx.spawn(async (cx) => {
        l.client = (await helper(["has-client"]).catch(() => null))?.client ?? false;
        if (!l.client) l.fields = [l.site, l.clientId, l.clientSecret];
        l.ready = true;
        cx.notify();
      });
    }
    for (const f of [l.site, l.email, l.token, l.clientId, l.clientSecret]) f?.on("submit", (_e, cx) => this.nextLoginField(f, cx));
    this.focusField(this.config.site ? l.fields[1] ?? l.site : l.site, cx);
    cx.notify();
  }

  nextLoginField(field, cx) {
    const l = this.login;
    const empty = l.fields.find((f) => f !== field && !f.value().trim());
    if (empty) this.focusField(empty, cx);
    else this.submitLogin(cx);
  }

  submitLogin(cx) {
    const l = this.login;
    if (!l || l.busy) return;
    if (l.fields.some((f) => !f.value().trim())) {
      l.error = "還有欄位沒填";
      return cx.notify();
    }
    const secrets = l.method === "token"
      ? { site: l.site.value(), email: l.email.value(), token: l.token.value() }
      : { site: l.site.value(), ...(l.client ? {} : { clientId: l.clientId.value(), clientSecret: l.clientSecret.value() }) };
    l.busy = true;
    l.error = "";
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const account = await signIn(l.method, secrets, randomUUID(), cx);
        l.token?.set_value("");
        l.clientSecret?.set_value("");
        forget(account.id);
        await this.readConfig();
        if (this.login === l) {
          this.use(account, cx);
          this.message = { text: `已登入 ${account.name}（${account.site}）`, level: "ok" };
        }
      } catch (e) {
        l.busy = false;
        l.error = message(e);
        if (l.method === "oauth" && !l.client) l.client = (await helper(["has-client"]).catch(() => null))?.client ?? false;
        if (l.client) l.fields = [l.site];
      }
      cx.notify();
    });
  }

  loginBack(cx) {
    const l = this.login;
    if (l.busy) cancelSignIn();
    else if (l.method) this.startLogin();
    else if (this.account) { this.stage = "main"; this.login = null; }
    else return this.close();
    this.leaveField(cx);
  }

  logout(account, cx) {
    this.closePanel(cx);
    cx.spawn(async (cx) => {
      try {
        await helper(["logout", account.id, CONFIG()]);
        forget(account.id);
        await this.readConfig();
        if (this.account?.id === account.id) {
          resetCache(null);
          this.account = null;
          if (this.accounts[0]) this.use(this.accounts[0], cx);
          else { this.stage = "login"; this.startLogin(); }
        }
        this.message = { text: `已登出 ${account.name}，鑰匙圈裡的憑證也刪了`, level: "ok" };
      } catch (e) {
        this.message = { text: `登出失敗：${message(e)}`, level: "error" };
      }
      cx.notify();
    });
  }

  // ---- loading -----------------------------------------------------------------------

  jql() {
    const recent = `(statusCategory != Done OR updated >= -${RECENT})`;
    const only = this.config.only ? `project = "${this.config.only}" AND ` : "";
    const who = this.tab.id === "mine" ? `${only}assignee = currentUser() AND ` : this.tab.id === "all" ? only : `project = "${this.tab.id}" AND `;
    return `${who}${recent} ORDER BY updated DESC`;
  }

  load(cx) {
    const { tab, account } = this;
    const turn = (this.turn = (this.turn ?? 0) + 1);
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await this.jira("POST", "/search/jql", { jql: this.jql(), fields: FIELDS, maxResults: 100 });
        const issues = (r.issues ?? []).map((i) => this.patched(i));
        if (this.account !== account) return;
        cache.lists[tab.id] = { issues, more: !!r.nextPageToken };
        if (turn !== this.turn) return;
        this.issues = issues;
        this.more = !!r.nextPageToken;
        this.error = "";
        this.keepSelection(cx);
        if (this.key) this.loadDetail(this.key, cx);
      } catch (e) {
        if (turn !== this.turn) return;
        if (this.issues) this.message = { text: `更新失敗：${message(e)}`, level: "error" };
        else this.error = message(e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  loadProjects(cx) {
    this.projects = cache.projects ?? [];
    const { account } = this;
    cx.spawn(async (cx) => {
      try {
        const r = await this.jira("GET", "/project/search?maxResults=50&orderBy=-lastIssueUpdatedTime");
        if (this.account !== account) return;
        this.projects = cache.projects = (r.values ?? []).map((p) => ({ id: p.key, label: p.name, projectId: p.id }));
      } catch {} // the list says what's wrong with the connection
      cx.notify();
    });
  }

  // Jira's search lags behind a change by a few seconds: keep showing ours meanwhile.
  patch(key, fields) {
    cache.patches[key] = { fields: { ...cache.patches[key]?.fields, ...fields }, until: Date.now() + 20000 };
    for (const list of Object.values(cache.lists)) for (const i of list.issues) if (i.key === key) Object.assign(i.fields, fields);
    for (const i of this.issues ?? []) if (i.key === key) Object.assign(i.fields, fields);
    if (cache.details[key]) Object.assign(cache.details[key].fields, fields);
  }

  patched(issue) {
    const p = cache.patches[issue.key];
    if (p && p.until > Date.now()) Object.assign(issue.fields, p.fields);
    return issue;
  }

  loadDetail(key, cx) {
    const { account } = this;
    cx.spawn(async (cx) => {
      try {
        const [issue, comments] = await Promise.all([
          this.jira("GET", `/issue/${key}?fields=${DETAIL.join(",")}`),
          this.jira("GET", `/issue/${key}/comment?orderBy=-created&maxResults=30`),
        ]);
        if (this.account !== account) return;
        cache.details[key] = { ...this.patched(issue), comments: (comments.comments ?? []).reverse(), commentTotal: comments.total ?? 0 };
        if (this.key === key) this.detailError = "";
      } catch (e) {
        if (this.key === key) this.detailError = message(e);
      }
      cx.notify();
    });
  }

  // ---- list and selection --------------------------------------------------------------

  groups() {
    const f = this.filter.trim().toLowerCase();
    const hit = (i) => !f || `${i.key} ${i.fields.summary} ${i.fields.assignee?.displayName ?? ""} ${i.fields.status.name} ${i.fields.parent?.fields?.summary ?? ""}`.toLowerCase().includes(f);
    const all = (this.issues ?? []).filter(hit);
    const due = (i) => i.fields.duedate ?? "9999";
    return GROUPS.map(([id, label]) => {
      const issues = all.filter((i) => (i.fields.status.statusCategory?.key ?? "new") === id);
      if (id !== "done") issues.sort((a, b) => (due(a) < due(b) ? -1 : due(a) > due(b) ? 1 : 0));
      return { id, label, issues, open: id !== "done" || this.showDone || !!f };
    }).filter((g) => g.issues.length);
  }

  visible() {
    return this.groups().flatMap((g) => (g.open ? g.issues : []));
  }

  current() {
    return cache.details[this.key] ?? (this.issues ?? []).find((i) => i.key === this.key) ?? null;
  }

  keepSelection(cx) {
    const list = this.visible();
    if (!this.key || !list.some((i) => i.key === this.key)) this.select(list[0]?.key ?? null, cx);
  }

  select(key, cx) {
    if (key === this.key) return;
    this.key = cache.key = key;
    this.detailError = "";
    if (!key) return;
    // Holding ↓ shouldn't ask Jira for every row on the way.
    cx.timer.after(cache.details[key] ? 400 : 140, (cx) => { if (this.key === key) this.loadDetail(key, cx); });
  }

  move(by, cx) {
    const list = this.visible();
    if (!list.length) return;
    const at = list.findIndex((i) => i.key === this.key);
    this.select(list[Math.max(0, Math.min(list.length - 1, at + by))].key, cx);
    let child = 0;
    for (const g of this.groups()) {
      child++;
      const i = g.open ? g.issues.findIndex((x) => x.key === this.key) : -1;
      if (i >= 0) { this.scroll.scroll_to_item(i === 0 ? child - 1 : child + i); break; }
      if (g.open) child += g.issues.length;
    }
  }

  // "only" in jira.json (G) keeps the whole popup to one project.
  tabs() {
    if (this.config.only) return [ALL, MINE];
    const list = [MINE, ALL, ...(this.projects ?? []).slice(0, 6)];
    return list.some((x) => x.id === this.tab.id) ? list : [...list, this.tab];
  }

  openScope(cx) {
    const now = this.config.only ?? null;
    const choose = (only, cx) => {
      this.closePanel(cx);
      cx.spawn(async (cx) => {
        try {
          await this.saveConfig((c) => { if (only) c.only = only; else delete c.only; });
          const projects = cache.projects;
          resetCache(this.account.id);
          cache.projects = projects;
          this.use(this.account, cx);
        } catch (e) {
          this.message = { text: `存不進 ${short(CONFIG())}：${message(e)}`, level: "error" };
        }
        cx.notify();
      });
    };
    this.openPicker("scope", "只看哪個專案？", async (query) => {
      const q = query.toLowerCase();
      return [
        { id: "every", label: "所有專案", sub: "", on: !now, pick: (cx) => choose(null, cx) },
        ...(this.projects ?? []).map((x) => ({ id: x.id, label: x.label, sub: x.id, on: x.id === now, pick: (cx) => choose(x.id, cx) })),
      ].filter((x) => !q || `${x.label} ${x.sub}`.toLowerCase().includes(q));
    }, cx, { query: "找專案…" });
  }

  setTab(tab, cx) {
    if (tab.id === this.tab.id) return;
    this.tab = cache.tab = tab;
    this.error = "";
    this.issues = cache.lists[tab.id]?.issues ?? null;
    this.more = cache.lists[tab.id]?.more ?? false;
    this.keepSelection(cx);
    this.load(cx);
    cx.notify();
  }

  url(key = this.key) {
    return `https://${this.account.site}/browse/${key}`;
  }

  // ---- changing issues -------------------------------------------------------------------

  // Shows the change at once, saves it, and puts the old value back if Jira refuses.
  change(key, fields, save, done, cx) {
    if (this.busy) return;
    const issue = cache.details[key] ?? (this.issues ?? []).find((i) => i.key === key);
    const before = Object.fromEntries(Object.keys(fields).map((k) => [k, issue?.fields[k] ?? null]));
    this.closePanel(cx);
    this.busy = "儲存中…";
    this.message = null;
    this.patch(key, fields);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await save();
        this.message = { text: `${key} ${done}`, level: "ok" };
      } catch (e) {
        this.patch(key, before);
        delete cache.patches[key];
        this.message = { text: `${key} 沒有改成功：${message(e)}`, level: "error" };
      }
      this.busy = null;
      cx.notify();
    });
  }

  transition(key, x, cx) {
    const needs = requiredFields(x);
    if (needs.length) {
      this.closePanel(cx);
      this.message = { text: `轉成「${x.to.name}」要先填${needs.join("、")}，已打開網頁`, level: "warn" };
      return this.browse(this.url(key), cx);
    }
    this.change(key, { status: x.to }, () => this.jira("POST", `/issue/${key}/transitions`, { transition: { id: x.id } }), `已轉成「${x.to.name}」`, cx);
  }

  setField(key, name, value, sent, done, cx) {
    this.change(key, { [name]: value }, () => this.jira("PUT", `/issue/${key}`, { fields: { [name]: sent } }), done, cx);
  }

  // ---- panels --------------------------------------------------------------------------------

  // A list to pick from. load(query) → [{ id, label, sub, color, pick(cx) }]
  openPicker(kind, title, load, cx, { query = null, hint = "" } = {}) {
    if (this.busy) return;
    const p = (this.panel = { kind, title, items: null, at: 0, error: "", hint, query: null });
    const refresh = (cx, enter = false) => {
      const query = p.query?.value().trim() ?? "";
      const turn = (p.turn = (p.turn ?? 0) + 1);
      cx.spawn(async (cx) => {
        try {
          const items = await load(query);
          if (turn !== p.turn) return;
          p.items = items;
          p.shownFor = query;
          p.error = "";
          p.at = Math.max(0, items.findIndex((i) => i.on));
          if (enter && items.length === 1 && this.panel === p) this.pick(0, cx);
        } catch (e) {
          if (turn !== p.turn) return;
          p.error = message(e);
          p.items = [];
        }
        cx.notify();
      });
    };
    if (query) {
      p.query = this.textInput({ placeholder: query });
      p.query.on("change", (_e, cx) => {
        const text = p.query.value();
        cx.timer.after(200, (cx) => { if (this.panel === p && p.query.value() === text) refresh(cx); });
      });
      p.query.on("submit", (_e, cx) => { 
        this.leftAt = Date.now();
        // ↵ right after typing: the list is still the old one, so don't pick from it.
        if (p.shownFor === p.query.value().trim()) this.pick(p.at, cx);
        else refresh(cx, true);
      });
      this.focusField(p.query, cx);
    } else {
      this.handle.focus();
    }
    refresh(cx);
    cx.notify();
  }

  pick(i, cx) {
    const item = this.panel?.items?.[i];
    if (item) item.pick(cx);
  }

  closePanel(cx) {
    this.panel = null;
    this.leaveField(cx);
  }

  openStatus(cx) {
    const key = this.key;
    const now = this.current()?.fields.status;
    this.openPicker("status", `${key} 改狀態`, async () => {
      const r = await this.jira("GET", `/issue/${key}/transitions?expand=transitions.fields`);
      return (r.transitions ?? []).filter((x) => x.to.id !== now?.id).map((x) => ({
        id: x.id, label: x.to.name, category: x.to.statusCategory?.key,
        sub: [x.name !== x.to.name && x.name, requiredFields(x).length && "要填欄位，會開網頁"].filter(Boolean).join(" · "),
        pick: (cx) => this.transition(key, x, cx),
      }));
    }, cx);
  }

  openAssignee(cx) {
    const key = this.key;
    const now = this.current()?.fields.assignee?.accountId ?? null;
    const set = (user, cx) => this.setField(key, "assignee", user, user ? { accountId: user.accountId } : null, user ? `指派給 ${user.displayName}` : "已取消指派", cx);
    this.openPicker("assignee", `${key} 改負責人`, async (query) => {
      const users = await this.jira("GET", `/user/assignable/search?issueKey=${key}&maxResults=30&query=${encodeURIComponent(query)}`);
      const me = this.account.accountId;
      const list = [...users].sort((a, b) => (b.accountId === me) - (a.accountId === me))
        .map((u) => ({ id: u.accountId, label: u.displayName, sub: u.accountId === me ? "我" : "", on: u.accountId === now, pick: (cx) => set(u, cx) }));
      return query || !now ? list : [...list, { id: "none", label: "不指派", sub: "", pick: (cx) => set(null, cx) }];
    }, cx, { query: "找人…" });
  }

  openPriority(cx) {
    const key = this.key;
    const now = this.current()?.fields.priority?.id;
    this.openPicker("priority", `${key} 改優先級`, async () => {
      const meta = await this.jira("GET", `/issue/${key}/editmeta`);
      const values = meta.fields?.priority?.allowedValues;
      if (!values?.length) throw new Error("這張單不能改優先級");
      return values.map((v) => ({ id: v.id, label: v.name, sub: "", on: v.id === now, pick: (cx) => this.setField(key, "priority", v, { id: v.id }, `優先級改成 ${v.name}`, cx) }));
    }, cx);
  }

  openDue(cx) {
    const key = this.key;
    const now = this.current()?.fields.duedate ?? null;
    const set = (day, cx) => this.setField(key, "duedate", day, day, day ? `到期日改成 ${shortDate(day)}` : "已清除到期日", cx);
    const option = (label, day) => ({ id: label, label, sub: day ? shortDate(day) : "", pick: (cx) => set(day, cx) });
    const monday = ((8 - new Date().getDay()) % 7) || 7;
    const friday = (5 - new Date().getDay() + 7) % 7;
    this.openPicker("due", `${key} 改到期日`, async (query) => {
      if (query) {
        const day = parseDue(query);
        if (!day) throw new Error("看不懂這個日期。可以打 12/25、2026-12-25、+3、明天");
        return [option(day, day)];
      }
      return [option("今天", addDays(Date.now(), 0)), option("明天", addDays(Date.now(), 1)), option("週五", addDays(Date.now(), friday)),
        option("下週一", addDays(Date.now(), monday)), ...(now ? [option("清除到期日", null)] : [])];
    }, cx, { query: "12/25、+3、明天…", hint: now ? `現在是 ${shortDate(now)}` : "現在沒有到期日" });
  }

  openAccounts(cx) {
    this.openPicker("account", "帳號", async () => [
      ...this.accounts.map((a) => ({
        id: a.id, label: a.name, sub: `${a.site} · ${a.kind === "oauth" ? "網頁授權" : "API token"}${a.email ? ` · ${a.email}` : ""}`, on: a.id === this.account.id,
        action: { label: "登出", run: (cx) => this.logout(a, cx) },
        pick: (cx) => {
          this.closePanel(cx);
          if (a.id === this.account.id) return;
          cx.spawn(async (cx) => {
            try { await this.saveConfig((c) => { c.active = a.id; }); } catch {} // only the default for next time
            this.use(a, cx);
            cx.notify();
          });
        },
      })),
      { id: "add", label: "＋ 新增帳號", sub: "網頁授權或 API token", pick: (cx) => { this.closePanel(cx); this.stage = "login"; this.startLogin(); cx.notify(); } },
    ], cx);
  }

  // Which folder a project's work happens in. then(folder, cx) runs once it's chosen.
  openFolder(project, then, cx) {
    const now = this.config.projects?.[project.key];
    const choose = (folder, cx) => {
      this.closePanel(cx);
      cx.spawn(async (cx) => {
        try {
          await this.saveConfig((c) => { c.projects = { ...c.projects, [project.key]: short(folder) }; });
          this.message = { text: `${project.key} 的資料夾是 ${short(folder)}`, level: "ok" };
          then?.(folder, cx);
        } catch (e) {
          this.message = { text: `存不進 ${short(CONFIG())}：${message(e)}`, level: "error" };
        }
        cx.notify();
      });
    };
    this.openPicker("folder", `${project.name}（${project.key}）在哪個資料夾？`, async () => {
      const here = panes().filter((p) => p.cwd && !spaces().find((s) => s.tabs?.some((c) => c.id === p.tab))?.machine).map((p) => p.cwd);
      const tops = await Promise.all([...new Set(here)].map((cwd) => exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 5000 }).then((r) => (r.code === 0 ? r.stdout.trim() : cwd), () => cwd)));
      const folders = [...new Set([...(now ? [expand(now)] : []), ...tops])].filter((f) => f !== home());
      return [
        ...folders.map((f) => ({ id: f, label: f.split("/").pop(), sub: short(f), on: !!now && f === expand(now), pick: (cx) => choose(f, cx) })),
        { id: "other", label: "選其他資料夾…", sub: "", pick: (cx) => cx.spawn(async (cx) => { const f = await pickFolder({ prompt: "選這個" }).catch(() => null); if (f) choose(f, cx); }) },
      ];
    }, cx, { hint: "會記住，之後按 F 可以改" });
  }

  openComment(cx) {
    if (this.busy) return;
    const body = this.watch(TextareaState.new({ placeholder: "寫留言…", rows: 6 }));
    this.panel = { kind: "comment", key: this.key, body, error: "" };
    this.focusField(body, cx);
    cx.notify();
  }

  sendComment(cx) {
    const p = this.panel;
    const text = p.body.value().trim();
    if (!text || p.saving) return;
    p.saving = true;
    p.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const c = await this.jira("POST", `/issue/${p.key}/comment`, { body: textToAdf(text) });
        const d = cache.details[p.key];
        if (d) { d.comments = [...d.comments, c]; d.commentTotal++; }
        this.message = { text: `已在 ${p.key} 留言`, level: "ok" };
        if (this.panel === p) this.closePanel(cx);
      } catch (e) {
        p.error = message(e); // the text stays in the box
      }
      p.saving = false;
      cx.notify();
    });
  }

  // ---- new issue -------------------------------------------------------------------------------

  openCreate(cx) {
    if (this.busy) return;
    const cur = this.current();
    // A subtask can't have subtasks: next to one, offer its parent.
    const f = cur?.fields;
    const parent = !cur ? null : f.issuetype?.subtask ? f.parent && { key: f.parent.key, summary: f.parent.fields?.summary, level: f.parent.fields?.issuetype?.hierarchyLevel ?? 0 }
      : { key: cur.key, summary: f.summary, level: f.issuetype?.hierarchyLevel ?? 0 };
    const p = (this.panel = {
      kind: "create", error: "", parent, under: !!parent && !!f?.issuetype?.subtask, types: null, type: null, mine: true,
      parentProject: f?.project?.key ?? null,
      project: f?.project?.key ?? this.config.only ?? (["mine", "all"].includes(this.tab.id) ? this.projects?.[0]?.id : this.tab.id) ?? null,
      summary: this.textInput({ placeholder: "標題" }),
      body: this.watch(TextareaState.new({ placeholder: "描述（可以不填）", rows: 7 })),
    });
    p.summary.on("submit", (_e, cx) => this.focusField(p.body, cx));
    this.loadTypes(cx);
    this.focusField(p.summary, cx);
    cx.notify();
  }

  loadTypes(cx) {
    const p = this.panel;
    p.types = null;
    p.type = null;
    if (p.under) p.project = p.parentProject;
    const turn = (p.turn = (p.turn ?? 0) + 1);
    cx.spawn(async (cx) => {
      try {
        if (!p.project) throw new Error("沒有可以開單的專案");
        const r = await this.jira("GET", `/issue/createmeta/${p.project}/issuetypes?maxResults=100`);
        if (turn !== p.turn) return;
        const level = p.under ? p.parent.level - 1 : null;
        p.types = (r.issueTypes ?? r.values ?? []).filter((x) => (p.under ? (x.hierarchyLevel ?? (x.subtask ? -1 : 0)) === level : !x.subtask));
        p.type = p.types.find((x) => /^(任務|task)$/i.test(x.name)) ?? p.types[0] ?? null;
        p.error = p.type ? "" : p.under ? "這個專案不能在它底下開單" : "你在這個專案不能開單";
      } catch (e) {
        if (turn !== p.turn) return;
        p.types = [];
        p.error = message(e);
      }
      cx.notify();
    });
  }

  create(cx) {
    const p = this.panel;
    const summary = p.summary.value().trim();
    if (p.saving || !p.type) return;
    if (!summary) {
      p.error = "要填標題";
      this.focusField(p.summary, cx);
      return cx.notify();
    }
    p.saving = true;
    p.error = "";
    cx.notify();
    const fields = { project: { key: p.project }, issuetype: { id: p.type.id }, summary };
    const text = p.body.value().trim();
    if (text) fields.description = textToAdf(text);
    if (p.under) fields.parent = { key: p.parent.key };
    if (p.mine) fields.assignee = { accountId: this.account.accountId };
    cx.spawn(async (cx) => {
      try {
        const made = await this.jira("POST", "/issue", { fields });
        this.message = { text: `已建立 ${made.key}`, level: "ok" };
        if (this.panel === p) this.closePanel(cx);
        // Search doesn't know it for a few seconds: put it in the list ourselves.
        const issue = await this.jira("GET", `/issue/${made.key}?fields=${DETAIL.join(",")}`).catch(() => null);
        const fits = this.tab.id === "all" || this.tab.id === p.project || (this.tab.id === "mine" && p.mine);
        if (issue && fits && !(this.issues ?? []).some((i) => i.key === issue.key)) this.issues = [issue, ...(this.issues ?? [])];
        if (issue && fits) this.select(made.key, cx);
      } catch (e) {
        p.error = message(e);
      }
      p.saving = false;
      cx.notify();
    });
  }

  // ---- AI ------------------------------------------------------------------------------------------

  work(cx) {
    const issue = this.current();
    if (!issue || this.busy) return;
    const start = (ai, cx) => {
      const saved = this.config.projects?.[issue.fields.project.key];
      if (!saved) return this.openFolder(issue.fields.project, (folder, cx) => this.launch(issue.key, folder, ai, cx), cx);
      this.closePanel(cx);
      this.launch(issue.key, expand(saved), ai, cx);
    };
    this.openPicker("ai", `${issue.key} 交給哪個 AI？`, async () => {
      const found = await Promise.all(AIS.map((ai) => exec("sh", ["-c", 'command -v "$1"', "sh", ai.argv[0]], { timeout: 5000 }).then((r) => r.code === 0, () => false)));
      const last = this.config.ai?.[issue.fields.project.key];
      const rows = await Promise.all(AIS.map(async (ai, i) => (ai.id === "claude" && found[i] ? claudes() : [ai])));
      return rows.flatMap((list, i) => list.map((ai) => ({
        id: ai.id, label: ai.name, icon: ai.icon, on: ai.id === last, onLabel: "上次用的",
        sub: found[i] ? ai.sub ?? ai.argv[0] : `找不到 ${ai.argv[0]}，要先安裝`,
        pick: (cx) => { if (found[i]) start(ai, cx); },
      })));
    }, cx, { hint: issue.fields.status.statusCategory?.key === "new" ? "會開新分頁，並把這張單轉成進行中" : "會開新分頁" });
  }

  launch(key, folder, ai, cx) {
    if (this.busy) return;
    this.busy = `準備交給 ${ai.name}…`;
    this.message = null;
    cx.notify();
    // Closing the popup cancels its tasks, so everything with Jira comes first.
    cx.spawn(async (cx) => {
      let note = "";
      try {
        const there = await exec("test", ["-d", folder], { timeout: 5000 });
        if (there.code !== 0) throw new Error(`找不到資料夾 ${short(folder)}，按 F 重新設定`);
        const [issue, comments, moves] = await Promise.all([
          this.jira("GET", `/issue/${key}?fields=${DETAIL.join(",")}`),
          this.jira("GET", `/issue/${key}/comment?orderBy=-created&maxResults=30`),
          this.jira("GET", `/issue/${key}/transitions?expand=transitions.fields`),
        ]);
        issue.comments = (comments.comments ?? []).reverse();
        const task = aiTask(issue, this.url(key));
        const place = spaces().filter((s) => !s.machine);
        const has = (s) => panes().some((p) => s.tabs?.some((c) => c.id === p.tab) && inside(p.cwd, folder));
        const space = place.find((s) => s.id === focused()?.space && has(s)) ?? place.find(has);
        if (space) run("tab.new", { name: key, space: space.id, folder, argv: ai.argv, task });
        else run("space.new", { name: folder.split("/").pop(), folder, tab: key, argv: ai.argv, task, machine: "" });

        // The AI is running from here on: a refused move is a note, not a failure.
        const status = issue.fields.status;
        if (status.statusCategory?.key === "new") {
          const x = startTransition(moves.transitions ?? []);
          if (!x) note = "這張單沒有可以轉成進行中的狀態";
          else if (requiredFields(x).length) note = `轉成「${x.to.name}」要先填${requiredFields(x).join("、")}，請到網頁處理`;
          else {
            try {
              await this.jira("POST", `/issue/${key}/transitions`, { transition: { id: x.id } });
              this.patch(key, { status: x.to });
            } catch (e) {
              note = `沒有轉成進行中：${message(e)}`;
            }
          }
        } else if (status.statusCategory?.key === "done") {
          note = `單子還是「${status.name}」，沒有重新打開`;
        }
      } catch (e) {
        this.busy = null;
        this.message = { text: message(e), level: "error" };
        return cx.notify();
      }
      this.busy = null;
      const project = key.replace(/-\d+$/, "");
      // Each project keeps its own: work on one login, side projects on another.
      await this.saveConfig((c) => { c.ai = { ...(typeof c.ai === "object" ? c.ai : {}), [project]: ai.id }; }).catch(() => {});
      if (note) notify({ title: `${key} 已交給 ${ai.name}`, body: note, level: "warning" });
      this.close();
    });
  }

  // ---- small actions ---------------------------------------------------------------------------------

  close() {
    closeOverlay(props().overlay);
  }

  browse(url, cx) {
    exec("open", [url], { timeout: 5000 }).catch((e) => { this.message = { text: `打不開網頁：${message(e)}`, level: "error" }; }).then(() => cx.notify());
  }

  copy(text, label, cx) {
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", 'printf %s "$1" | pbcopy', "sh", text], { timeout: 5000 }).catch(() => null);
      this.message = r?.code === 0 ? { text: `已複製${label}：${text}`, level: "ok" } : { text: "複製失敗", level: "error" };
      cx.notify();
    });
  }

  // ---- keys --------------------------------------------------------------------------------------------

  onKey(e, cx) {
    const k = e.key;
    const cmd = e.modifiers.platform || e.modifiers.control;
    const p = this.panel;
    const used = () => { cx.stop_propagation(); cx.notify(); };

    if (k === "escape") {
      used();
      if (this.stage === "login") return this.loginBack(cx);
      if (p) return p.saving ? undefined : this.closePanel(cx);
      if (this.field === this.search || this.filter) {
        this.search.set_value("");
        this.filter = "";
        this.keepSelection(cx);
        return this.leaveField(cx);
      }
      return this.close();
    }
    if (cmd && k === "enter" && p?.kind === "comment") { used(); return this.sendComment(cx); }
    if (cmd && k === "enter" && p?.kind === "create") { used(); return this.create(cx); }
    if (k === "tab" && this.stage === "login" && this.login.fields && !this.login.busy) {
      const l = this.login.fields;
      used();
      return this.focusField(l[(l.indexOf(this.field) + (e.modifiers.shift ? l.length - 1 : 1)) % l.length] ?? l[0], cx);
    }
    if (k === "tab" && p?.kind === "create") { used(); return this.focusField(this.field === p.summary ? p.body : p.summary, cx); }
    if (cmd || e.modifiers.alt) return;

    if (p?.items && (k === "up" || k === "down")) {
      const n = p.items.length;
      if (n) p.at = (p.at + (k === "down" ? 1 : n - 1)) % n;
      this.pickScroll.scroll_to_item(p.at);
      return used();
    }
    if (this.stage === "main" && !p && (k === "up" || k === "down")) { this.move(k === "down" ? 1 : -1, cx); return used(); }
    if (this.field) return;
    if (k === "enter" && e.is_held) return used(); // held down, ↵ would also pick from the list it opened
    if (k === "enter" && Date.now() - (this.leftAt ?? 0) < 200) return used();
    if (p) {
      if (k === "enter" && p.items) { used(); this.pick(p.at, cx); }
      return;
    }
    if (isHelpKey(e)) { cx.stop_propagation(); return showKeys("jira", "jira"); }
    if (this.stage !== "main") return;

    const issue = this.current();
    const tabs = this.tabs();
    const at = tabs.findIndex((x) => x.id === this.tab.id);
    if (k === "/") this.focusField(this.search, cx);
    else if (k === "left") this.setTab(tabs[(at + tabs.length - 1) % tabs.length], cx);
    else if (k === "right") this.setTab(tabs[(at + 1) % tabs.length], cx);
    else if (k === "r") { this.message = null; this.load(cx); }
    else if (k === "u") this.openAccounts(cx);
    else if (k === "n") this.openCreate(cx);
    else if (k === "g") this.openScope(cx);
    else if (!issue) return;
    else if (k === "enter") this.work(cx);
    else if (k === "s") this.openStatus(cx);
    else if (k === "c") this.openComment(cx);
    else if (k === "a") this.openAssignee(cx);
    else if (k === "p") this.openPriority(cx);
    else if (k === "d") this.openDue(cx);
    else if (k === "f") this.openFolder(issue.fields.project, null, cx);
    else if (k === "b") this.copy(branchName(issue.key, issue.fields.summary), "分支名", cx);
    else if (k === "y") this.copy(this.url(), "連結", cx);
    else if (k === "o") this.browse(this.url(), cx);
    else return;
    used();
  }

  // ---- pieces --------------------------------------------------------------------------------------------

  color(t, category) {
    return category === "done" ? t.ansi2 : category === "indeterminate" ? t.ansi4 : t.muted;
  }

  // The same color, see-through: a label's background.
  tint(color, alpha) {
    return /^#[0-9a-f]{6}/i.test(color) ? color.slice(0, 7) + alpha : color;
  }

  // An issue's number as a label in its status color. width lines titles up in the list.
  keyTag(t, key, category, width = null) {
    const color = this.color(t, category);
    return h_flex().flex_none().h(19).px(6).items_center().justify_center().rounded(5).bg(this.tint(color, "26"))
      .when(!!width, (el) => el.w(width))
      .child(div().text_size(10.5).font_semibold().text_color(color).child(key));
  }

  button(t, id, text, onClick, { key = "", primary = false } = {}) {
    return h_flex().id(id).flex_none().gap(6).px(9).py(4).rounded(6).items_center().cursor_pointer().text_size(11.5)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .hover((s) => (primary ? s.opacity(0.88) : s.bg(t.hover)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { onClick(cx); cx.notify(); })
      .child(text)
      .when(!!key, (el) => el.child(div().text_size(10.5).opacity(0.6).child(key)));
  }

  chip(t, id, text, on, onClick) {
    return div().id(id).flex_none().px(9).py(4).rounded(6).cursor_pointer().text_size(11.5)
      .bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { onClick(cx); cx.notify(); })
      .child(text);
  }

  inputBox(t, state, id) {
    return h_flex().id(id).h(34).w_full().flex_none().px(10).items_center().rounded(8).border_1()
      .border_color(this.field === state ? t.accent : t.border).bg(t.background)
      .child(Input.new(state).flex_1().h_full().text_size(12.8).text_color(t.foreground));
  }

  areaBox(t, state, id, height) {
    return div().id(id).w_full().h(height).flex_none().p(10).rounded(8).border_1()
      .border_color(this.field === state ? t.accent : t.border).bg(t.background)
      .child(Textarea.new(state).size_full().text_size(12.8).text_color(t.foreground));
  }

  spinner(t, size = 12) {
    return svg("mods/workspace-chrome/spinner.svg").size(size).flex_none().text_color(t.working).spin(900);
  }

  due(t, f) {
    if (!f.duedate) return null;
    const today = isoDate(Date.now());
    const open = f.status.statusCategory?.key !== "done";
    const late = open && f.duedate < today;
    const soon = open && f.duedate <= addDays(Date.now(), 1);
    return { text: `${shortDate(f.duedate)}${late ? " 逾期" : f.duedate === today && open ? " 今天" : ""}`, color: late ? t.ansi1 : soon ? t.ansi3 : t.dim };
  }

  row(t, issue, width) {
    const f = issue.fields;
    const on = issue.key === this.key;
    const due = this.due(t, f);
    const who = this.tab.id === "mine" ? "" : f.assignee?.displayName ?? "沒有人";
    const under = [f.parent && `↳ ${f.parent.fields?.summary ?? f.parent.key}`, who].filter(Boolean).join("  ·  ");
    return v_flex().id(`j-${issue.key}`).flex_none().mx(6).px(10).py(6).gap(2).rounded(7).cursor_pointer()
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { this.select(issue.key, cx); if (!this.panel) this.leaveField(cx); cx.notify(); })
      .child(h_flex().gap(8).items_center()
        .child(this.keyTag(t, issue.key, f.status.statusCategory?.key, width))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(f.summary))
        .when(!!due, (el) => el.child(div().flex_none().text_size(11).text_color(due.color).child(due.text))))
      .when(!!under, (el) => el.child(div().pl(width + 8).truncate().text_size(11).text_color(t.dim).child(under)));
  }

  list(t) {
    let body;
    if (this.error) {
      body = v_flex().p(16).gap(10).items_start()
        .child(div().w_full().text_color(t.ansi1).child(this.error))
        .child(h_flex().gap(6).child(this.button(t, "j-retry", "再試一次", (cx) => { this.error = ""; this.load(cx); }, { key: "R" })).child(this.button(t, "j-relogin", "帳號", (cx) => this.openAccounts(cx), { key: "U" })));
    } else if (!this.issues) {
      body = h_flex().p(16).gap(8).items_center().child(this.spinner(t)).child(div().text_color(t.dim).child("讀取中…"));
    } else {
      const groups = this.groups();
      const width = 14 + 7 * Math.max(5, ...groups.flatMap((g) => (g.open ? g.issues.map((i) => i.key.length) : [])));
      body = v_flex().id("j-list").flex_1().min_h(0).py(4).overflow_y_scrollbar().track_scroll(this.scroll)
        .children(groups.flatMap((g) => [
          h_flex().id(`j-g-${g.id}`).flex_none().px(12).pt(12).pb(6).gap(8).items_center().text_size(11).text_color(t.dim)
            .when(g.id === "done", (el) => el.cursor_pointer().on_click((_e, cx) => { this.showDone = !this.showDone; this.keepSelection(cx); cx.notify(); }))
            .child(h_flex().flex_none().h(24).px(10).gap(7).items_center().rounded(12).bg(this.tint(this.color(t, g.id), "33"))
              .child(div().size(7).flex_none().rounded(4).bg(this.color(t, g.id)))
              .child(div().text_size(12.5).font_semibold().text_color(g.id === "new" ? t.foreground : this.color(t, g.id)).child(g.label))
              .child(div().text_size(11.5).text_color(t.muted).child(`${g.issues.length}`))
              .when(g.id === "done", (el) => el.child(div().text_color(t.muted).child(g.open ? "▾" : "▸"))))
            .child(div().flex_1().h(1).bg(t.border)),
          ...(g.open ? g.issues.map((i) => this.row(t, i, width)) : []),
        ]))
        .when(!groups.length, (el) => el.child(div().p(16).text_color(t.dim).child(this.filter ? "沒有符合的單" : "沒有單")))
        .when(this.more, (el) => el.child(div().flex_none().px(16).py(8).text_size(11).text_color(t.dim).child("只列出最近更新的 100 張")));
    }
    return v_flex().w(LIST).flex_none().h_full().min_h(0).border_r(1).border_color(t.border).child(body);
  }

  detail(t) {
    const issue = this.current();
    if (!issue) return div();
    const f = issue.fields;
    const full = !!cache.details[this.key];
    const due = this.due(t, f);
    const meta = (id, label, text, onClick, color = t.foreground) => h_flex().id(id).flex_none().gap(6).px(8).py(4).rounded(6).items_center().cursor_pointer().text_size(11.5).bg(t.raised)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(cx))
      .child(div().text_color(t.dim).child(label)).child(div().text_color(color).child(text));
    const link = (id, i) => h_flex().id(id).gap(8).py(2).items_center().cursor_pointer().rounded(5).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { if ((this.issues ?? []).some((x) => x.key === i.key)) { this.select(i.key, cx); cx.notify(); } else this.browse(this.url(i.key), cx); })
      .child(this.keyTag(t, i.key, i.fields?.status?.statusCategory?.key))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(i.fields?.summary ?? ""));
    const title = (text) => div().pt(6).text_size(11).font_semibold().text_color(t.dim).child(text);
    const text = full ? adfToMarkdown(f.description) : "";
    return v_flex().id(`j-detail-${this.key}`).flex_1().min_w(0).h_full().min_h(0).overflow_y_scrollbar().p(20).gap(10)
      .when(!!f.parent, (el) => el.child(link("j-parent", f.parent)))
      .child(v_flex().flex_none().gap(3)
        .child(h_flex().gap(8).pb(2).items_center().child(this.keyTag(t, issue.key, f.status.statusCategory?.key))
          .child(div().text_size(11.5).text_color(t.dim).child(`${f.issuetype?.name ?? ""} · ${ago(f.updated)}更新`)))
        .child(div().w_full().text_size(17).font_semibold().text_color(t.foreground).child(f.summary)))
      .child(h_flex().flex_none().gap(6).flex_wrap()
        .child(meta("j-m-status", "狀態", f.status.name, (cx) => this.openStatus(cx), this.color(t, f.status.statusCategory?.key)))
        .child(meta("j-m-who", "負責人", f.assignee?.displayName ?? "沒有人", (cx) => this.openAssignee(cx)))
        .child(meta("j-m-prio", "優先級", f.priority?.name ?? "—", (cx) => this.openPriority(cx)))
        .child(meta("j-m-due", "到期", due?.text ?? "—", (cx) => this.openDue(cx), due?.color ?? t.foreground)))
      .child(h_flex().flex_none().gap(6).flex_wrap()
        .child(this.button(t, "j-work", "交給 AI", (cx) => this.work(cx), { key: "↵", primary: true }))
        .child(this.button(t, "j-comment", "留言", (cx) => this.openComment(cx), { key: "C" }))
        .child(this.button(t, "j-branch", "複製分支名", (cx) => this.copy(branchName(issue.key, f.summary), "分支名", cx), { key: "B" }))
        .child(this.button(t, "j-open", "開網頁", (cx) => this.browse(this.url(), cx), { key: "O" })))
      .when(!!this.detailError, (el) => el.child(div().text_color(t.ansi1).child(this.detailError)))
      .when(!full && !this.detailError, (el) => el.child(h_flex().gap(8).items_center().child(this.spinner(t)).child(div().text_color(t.dim).child("讀取內容…"))))
      .when(full, (el) => el
        .child(title("描述"))
        .child(text ? div().w_full().text_color(t.foreground).child(TextView.markdown(`j-desc-${this.key}`, text).selectable(true).raw_html(false)) : div().text_color(t.dim).child("沒有描述"))
        .when(!!f.subtasks?.length, (d) => d.child(title(`子任務 ${f.subtasks.length}`)).child(v_flex().children(f.subtasks.map((s) => link(`j-sub-${s.key}`, s)))))
        .child(title(`留言 ${issue.commentTotal || ""}`))
        .when(issue.commentTotal > issue.comments?.length, (d) => d.child(div().text_size(11).text_color(t.dim).child(`只顯示最新 ${issue.comments.length} 則`)))
        .children((issue.comments ?? []).map((c) => v_flex().w_full().flex_none().gap(3).p(10).rounded(8).bg(t.raised)
          .child(h_flex().gap(8).text_size(11).child(div().text_color(t.foreground).font_semibold().child(c.author?.displayName ?? "?")).child(div().text_color(t.dim).child(ago(c.created))))
          .child(div().w_full().text_size(12.5).text_color(t.foreground).child(TextView.markdown(`j-c-${c.id}`, adfToMarkdown(c.body)).selectable(true).raw_html(false)))))
        .when(!issue.comments?.length, (d) => d.child(div().text_color(t.dim).child("還沒有留言"))));
  }

  pickerPanel(t, p) {
    return v_flex().size_full().min_h(0).gap(10)
      .when(!!p.query, (el) => el.child(this.inputBox(t, p.query, "j-pq")))
      .when(!!p.hint, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(p.hint)))
      .when(!!p.error, (el) => el.child(div().flex_none().text_color(t.ansi1).child(p.error)))
      .when(!p.items, (el) => el.child(h_flex().gap(8).items_center().child(this.spinner(t)).child(div().text_color(t.dim).child("讀取中…"))))
      .when(!!p.items, (el) => el.child(
        v_flex().id("j-pick").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.pickScroll)
          .children(p.items.map((item, i) => h_flex().id(`j-p-${item.id}`).flex_none().h(36).px(10).gap(10).items_center().rounded(7).cursor_pointer()
            .when(i === p.at, (d) => d.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { item.pick(cx); cx.notify(); })
            .when(!!item.icon, (d) => d.child(image(item.icon).size(18).flex_none()))
            .child(div().flex_none().text_color(item.category ? this.color(t, item.category) : t.foreground).child(item.label))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(item.sub ?? ""))
            .when(!!item.on, (d) => d.child(div().flex_none().text_size(11.5).text_color(t.dim).child(item.onLabel ?? "目前")))
            .when(!!item.action, (d) => d.child(div().id(`j-pa-${item.id}`).flex_none().px(7).py(3).rounded(5).text_size(11).text_color(t.muted)
              .hover((s) => s.bg(t.raised).text_color(t.foreground))
              .on_click((_e, cx) => { cx.stop_propagation(); item.action.run(cx); cx.notify(); }).child(item.action.label)))))
          .when(!p.items.length && !p.error, (d) => d.child(div().p(10).text_color(t.dim).child("沒有可以選的")))));
  }

  commentPanel(t, p) {
    return v_flex().w_full().gap(10)
      .child(this.areaBox(t, p.body, "j-cbody", 170))
      .when(!!p.error, (el) => el.child(div().text_color(t.ansi1).child(p.error)))
      .child(h_flex().gap(8).items_center()
        .child(this.button(t, "j-csend", p.saving ? "送出中…" : "送出", (cx) => this.sendComment(cx), { key: "⌘↵", primary: true }))
        .child(div().text_size(11.5).text_color(t.dim).child("看得到這張單的人都看得到留言")));
  }

  createPanel(t, p) {
    const line = (label, el) => h_flex().w_full().flex_none().gap(10).items_start()
      .child(div().w(52).flex_none().pt(5).text_size(11.5).text_color(t.dim).child(label)).child(el);
    const wrap = () => h_flex().flex_1().min_w(0).gap(6).flex_wrap();
    const { only } = this.config;
    const projects = only ? (this.projects ?? []).filter((x) => x.id === only) : (this.projects ?? []).slice(0, 12);
    return v_flex().id("j-create").size_full().min_h(0).gap(10).overflow_y_scrollbar()
      .when(!!p.parent, (el) => el.child(line("位置", wrap()
        .child(this.chip(t, "j-n-top", "獨立的單", !p.under, (cx) => { p.under = false; this.loadTypes(cx); }))
        .child(this.chip(t, "j-n-under", `在 ${p.parent.key} 底下`, p.under, (cx) => { p.under = true; this.loadTypes(cx); })))))
      .when(p.under, (el) => el.child(line("", div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(p.parent.summary ?? ""))))
      .when(!p.under, (el) => el.child(line("專案", wrap().children(projects.map((x) => this.chip(t, `j-n-p-${x.id}`, x.label, x.id === p.project, (cx) => { p.project = x.id; this.loadTypes(cx); }))))))
      .child(line("類型", !p.types ? this.spinner(t) : wrap().children(p.types.map((x) => this.chip(t, `j-n-t-${x.id}`, x.name, x === p.type, () => { p.type = x; })))))
      .child(line("負責人", wrap()
        .child(this.chip(t, "j-n-me", "我", p.mine, () => { p.mine = true; }))
        .child(this.chip(t, "j-n-none", "先不指派", !p.mine, () => { p.mine = false; }))))
      .child(this.inputBox(t, p.summary, "j-n-summary"))
      .child(this.areaBox(t, p.body, "j-n-body", 170))
      .when(!!p.error, (el) => el.child(div().flex_none().text_color(t.ansi1).child(p.error)))
      .child(h_flex().flex_none().child(this.button(t, "j-n-go", p.saving ? "建立中…" : "建立", (cx) => this.create(cx), { key: "⌘↵", primary: true })));
  }

  side(t) {
    const p = this.panel;
    if (!p) return this.detail(t);
    const title = p.kind === "comment" ? `在 ${p.key} 留言` : p.kind === "create" ? "開新單" : p.title;
    return v_flex().flex_1().min_w(0).h_full().min_h(0).p(20).gap(12)
      .child(h_flex().flex_none().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(title))
        .child(this.button(t, "j-pback", "返回", (cx) => { if (!p.saving) this.closePanel(cx); }, { key: "Esc" })))
      .child(div().flex_1().min_h(0).w_full().child(p.kind === "comment" ? this.commentPanel(t, p) : p.kind === "create" ? this.createPanel(t, p) : this.pickerPanel(t, p)));
  }

  loginView(t) {
    const l = this.login;
    const card = (id, title, lines, method) => v_flex().id(id).flex_1().p(18).gap(8).rounded(10).border_1().border_color(t.border).bg(t.raised).cursor_pointer()
      .hover((s) => s.border_color(t.accent)).on_click((_e, cx) => this.chooseLogin(method, cx))
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child(title))
      .children(lines.map((x) => div().w_full().text_size(12).text_color(t.muted).child(x)));
    const label = (text, el) => v_flex().w_full().gap(4).child(div().text_size(11.5).text_color(t.dim).child(text)).child(el);
    const step = (n, text, extra) => h_flex().w_full().gap(8).items_start().text_size(12).text_color(t.muted)
      .child(div().flex_none().text_color(t.dim).child(`${n}.`)).child(v_flex().flex_1().min_w(0).gap(4).items_start().child(div().w_full().child(text)).when(!!extra, (el) => el.child(extra)));

    let body;
    if (!l.method) {
      body = v_flex().w(640).gap(16)
        .child(div().text_size(18).font_semibold().text_color(t.foreground).child("用哪種方式登入 Jira？"))
        .child(h_flex().w_full().gap(12).items_stretch()
          .child(card("j-l-web", "網頁授權", ["在瀏覽器登入、選帳號、按同意", "第一次要先建一個 OAuth app（4 個步驟）"], "oauth"))
          .child(card("j-l-token", "API token", ["貼上 Email 和 token 就能用", "設定最快，token 最長一年要換一次"], "token")))
        .child(div().text_size(11.5).text_color(t.dim).child("憑證只存在這台 Mac 的鑰匙圈。可以登入多個帳號，之後按 U 切換。"));
    } else if (l.busy) {
      body = v_flex().w(480).gap(14).items_center()
        .child(this.spinner(t, 20))
        .child(div().text_color(t.foreground).child(l.method === "oauth" ? "在瀏覽器完成授權，這裡會自動繼續" : "確認帳號中…"))
        .when(l.method === "oauth", (el) => el.child(div().text_size(11.5).text_color(t.dim).child("要換帳號，在授權頁右上角切換")))
        .child(this.button(t, "j-l-cancel", "取消", (cx) => this.loginBack(cx), { key: "Esc" }));
    } else if (l.method === "token") {
      body = v_flex().w(480).gap(12)
        .child(div().text_size(18).font_semibold().text_color(t.foreground).child("用 API token 登入"))
        .child(label("Jira 網址", this.inputBox(t, l.site, "j-l-site")))
        .child(label("Email", this.inputBox(t, l.email, "j-l-email")))
        .child(label("API token", this.inputBox(t, l.token, "j-l-tok")))
        .when(!!l.error, (el) => el.child(div().w_full().text_color(t.ansi1).child(l.error)))
        .child(h_flex().gap(8)
          .child(this.button(t, "j-l-go", "登入", (cx) => this.submitLogin(cx), { key: "↵", primary: true }))
          .child(this.button(t, "j-l-make", "去建立 token", (cx) => this.browse(TOKEN_PAGE, cx)))
          .child(this.button(t, "j-l-back", "返回", (cx) => this.loginBack(cx), { key: "Esc" })));
    } else {
      body = v_flex().w(560).gap(12)
        .child(div().text_size(18).font_semibold().text_color(t.foreground).child("用網頁授權登入"))
        .when(l.ready && !l.client, (el) => el
          .child(step(1, "在 Atlassian 開發者網站按 Create → OAuth 2.0 integration", this.button(t, "j-l-apps", "打開開發者網站", (cx) => this.browse(APPS_PAGE, cx))))
          .child(step(2, "Permissions：加入 Jira API，勾 read:jira-work、write:jira-work、read:jira-user"))
          .child(step(3, `Authorization：Callback URL 填 ${CALLBACK}`, this.button(t, "j-l-cb", "複製 Callback URL", (cx) => this.copy(CALLBACK, " Callback URL", cx))))
          .child(step(4, "Settings：把 Client ID 和 Secret 貼到下面（只要做這一次）"))
          .child(this.inputBox(t, l.clientId, "j-l-cid"))
          .child(this.inputBox(t, l.clientSecret, "j-l-sec")))
        .child(label("Jira 網址", this.inputBox(t, l.site, "j-l-site")))
        .when(!!l.error, (el) => el.child(div().w_full().text_color(t.ansi1).child(l.error)))
        .child(h_flex().gap(8)
          .child(this.button(t, "j-l-go", "打開瀏覽器授權", (cx) => this.submitLogin(cx), { key: "↵", primary: true }))
          .when(l.client, (el) => el.child(this.button(t, "j-l-newapp", "換一個 OAuth app", () => { l.client = false; l.fields = [l.site, l.clientId, l.clientSecret]; })))
          .child(this.button(t, "j-l-back", "返回", (cx) => this.loginBack(cx), { key: "Esc" })));
    }
    return v_flex().flex_1().min_h(0).w_full().items_center().justify_center().child(body);
  }

  header(t) {
    return h_flex().flex_none().h(52).px(16).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().pr(6).text_size(15).font_semibold().text_color(t.foreground).child("Jira"))
      .child(this.button(t, "j-scope", this.config.only ? this.projects?.find((x) => x.id === this.config.only)?.label ?? this.config.only : "所有專案", (cx) => this.openScope(cx), { key: "G" }))
      .child(h_flex().flex_1().min_w(0).gap(4).overflow_hidden().children(this.tabs().map((x) => this.chip(t, `j-t-${x.id}`, x.label, x.id === this.tab.id, (cx) => { this.panel = null; this.setTab(x, cx); this.leaveField(cx); }))))
      .when(this.loading || !!this.busy, (el) => el.child(this.spinner(t)))
      .child(h_flex().w(230).h(30).flex_none().px(9).gap(7).items_center().rounded(8).border_1().border_color(this.field === this.search ? t.accent : t.border).bg(t.background)
        .child(svg("mods/workspace-chrome/search.svg").size(13).flex_none().text_color(t.dim))
        .child(Input.new(this.search).flex_1().h_full().text_size(12).text_color(t.foreground)))
      .child(this.button(t, "j-new", "開單", (cx) => this.openCreate(cx), { key: "N" }))
      .child(this.button(t, "j-acct", this.account.name, (cx) => this.openAccounts(cx), { key: "U" }));
  }

  render() {
    const t = theme();
    const colors = { ok: t.ansi2, warn: t.ansi3, error: t.ansi1 };
    const root = v_flex().id("jira").track_focus(this.handle).size_full().min_h(0).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => this.onKey(e, cx));
    if (this.stage === "boot") return root.items_center().justify_center().child(this.spinner(t, 20));
    if (this.stage === "login") return root.child(this.loginView(t));
    const note = this.busy ? { text: this.busy, color: t.muted } : this.message ? { text: this.message.text, color: colors[this.message.level] }
      : { text: "↵ 交給 AI · S 狀態 · C 留言 · A 負責人 · P 優先級 · D 到期日 · N 開單 · / 篩選 · ? 全部快捷鍵", color: t.dim };
    return root
      .child(this.header(t))
      .child(h_flex().flex_1().min_h(0).w_full().items_stretch().child(this.list(t)).child(this.side(t)))
      .child(h_flex().flex_none().h(30).px(16).items_center().border_t(1).border_color(t.border).text_size(11)
        .child(div().flex_1().min_w(0).truncate().text_color(note.color).child(note.text)));
  }
}
