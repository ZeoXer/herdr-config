// Deploy: a popup (⌘⇧U) to deploy the focused pane's project, for any project.
// How a project deploys is one entry in ~/.config/herdr-app/deploy.json (E opens it);
// without one it guesses from the folder (package.json deploy scripts, wrangler, fly)
// and asks before running a guess (S saves the guesses as the project's entry).
//
// The popup shows the git state (commit, behind/ahead, uncommitted files) and the
// options: L include uncommitted changes (off: they're stashed and put back after),
// P pull first, D dry run. ↵ runs it in a new tab through run.sh, so the output is
// live and a notification says how it ended. Targets with "confirm" ask twice.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, run, theme, closeOverlay, openOverlay, props, focused, spaces, appHome, home, checking, readTextFile, writeTextFile, notify } from "herdr";

// "?" shows this mod's keys in help-plus; Esc there comes back here.
const isHelpKey = (e) => e.key === "?" || (e.key === "/" && e.modifiers.shift && !e.modifiers.platform && !e.modifiers.control);
function showKeys(name, back) {
  openOverlay({ mod: "help-plus", kind: "dialog", width: 760, height: 0.86, props: { mod: name, back } });
  if (back) closeOverlay(props().overlay);
}

const ROW = 46;
const CONFIG = () => `${appHome()}/deploy.json`;
const RUNNER = () => `${appHome()}/mods/deploy/run.sh`;

const TEMPLATE = `{
  "// 說明": [
    "每個專案一筆：path 是專案資料夾（~ 可以用），targets 是它的部署方式。",
    "run：部署指令，在 path（或 path/cwd）執行。其他都是選填：",
    "  dryRun：只檢查不部署的指令（D 切換）",
    "  url：部署完通知裡顯示的網址（不給就用輸出裡最後一個網址）",
    "  includeLocal：預設要不要包含還沒 commit 的修改（不給就是 false）",
    "  confirm：部署前要再確認一次的提醒",
    "  status：一行指令，輸出顯示在目標下面（例如線上現在是哪個版本）",
    "  cwd：在專案裡的哪個子資料夾執行"
  ]
}
`;

const expand = (p) => (p.startsWith("~/") ? home() + p.slice(1) : p === "~" ? home() : p).replace(/\/+$/, "");
const join = (a, b) => (b ? `${a}/${b.replace(/^\.\/?/, "")}`.replace(/\/+$/, "") : a);
const short = (p) => (p.startsWith(home() + "/") ? "~" + p.slice(home().length) : p);

function parseConfig(text) {
  if (text == null) return { projects: {} };
  const json = JSON.parse(text);
  const projects = {};
  for (const [name, p] of Object.entries(json)) {
    if (name.startsWith("//") || !p || typeof p !== "object" || !p.path) continue;
    projects[name] = p;
  }
  return { projects, json };
}

// Folder → the config project it's in (the deepest path that contains it).
function matchProject(projects, folders) {
  let best = null;
  for (const [name, p] of Object.entries(projects)) {
    const path = expand(p.path);
    const hit = folders.some((f) => f === path || f.startsWith(path + "/"));
    if (hit && (!best || path.length > best.path.length)) best = { name, path, targets: p.targets ?? [] };
  }
  return best;
}

async function guessTargets(dir) {
  const ls = await exec("ls", ["-a"], { cwd: dir, timeout: 5000 }).catch(() => null);
  const names = new Set((ls?.stdout ?? "").split("\n"));
  const out = [];
  if (names.has("package.json")) {
    const pm = names.has("pnpm-lock.yaml") ? "pnpm" : names.has("yarn.lock") ? "yarn" : names.has("bun.lock") || names.has("bun.lockb") ? "bun" : "npm";
    try {
      const pkg = JSON.parse((await readTextFile(`${dir}/package.json`)) ?? "{}");
      for (const s of Object.keys(pkg.scripts ?? {})) {
        if (/^deploy([:_-]|$)/.test(s)) out.push({ name: s, run: `${pm} run ${s}` });
      }
    } catch {}
  }
  if (!out.length && ["wrangler.toml", "wrangler.json", "wrangler.jsonc"].some((f) => names.has(f))) {
    out.push({ name: "Cloudflare (wrangler)", run: "npx wrangler deploy", dryRun: "npx wrangler deploy --dry-run" });
  }
  if (names.has("fly.toml")) out.push({ name: "Fly.io", run: "fly deploy" });
  return out.map((t) => ({ ...t, guessed: true }));
}

export default class Deploy extends View {
  init(_props, cx) {
    this.state = "loading"; // loading | ready | none | error
    this.error = "";
    this.at = 0;
    this.targets = [];
    this.git = null; // { branch, sha, upstream, ahead, behind, dirty: [], fetching }
    this.include = false;
    this.pull = false;
    this.dry = false;
    this.armed = false; // the selected target's confirm was shown once
    this.message = null;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    if (checking()) {
      this.state = "none";
      return;
    }
    cx.spawn(async (cx) => {
      try {
        await this.load(cx);
      } catch (e) {
        this.state = "error";
        this.error = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  async load(cx) {
    const f = focused();
    const space = spaces().find((s) => s.id === f?.space);
    if (space?.machine) {
      this.state = "error";
      this.error = "這個空間在另一台電腦上，部署只支援這台電腦的資料夾。";
      return;
    }
    this.cwd = (f?.cwd ?? space?.folder) || null;
    if (!this.cwd) {
      this.state = "error";
      this.error = "找不到目前分頁所在的資料夾。";
      return;
    }

    const git = (args, timeout = 8000) => exec("git", args, { cwd: this.cwd, timeout })
      .then((r) => (r.code === 0 ? r.stdout.trim() : null), () => null);
    this.repo = (await git(["rev-parse", "--show-toplevel"])) ?? "";

    let config;
    try {
      this.configText = await readTextFile(CONFIG());
      config = parseConfig(this.configText);
    } catch (e) {
      this.state = "error";
      this.error = `${short(CONFIG())} 讀不懂：${e?.message ?? e}（按 E 打開修改）`;
      return;
    }
    const match = matchProject(config.projects, [this.cwd, this.repo].filter(Boolean));
    if (match) {
      this.project = match.name;
      this.root = match.path;
      this.targets = match.targets.filter((t) => t && t.run).map((t) => ({ ...t, name: t.name ?? t.run }));
    } else {
      this.root = this.repo || this.cwd;
      this.project = this.root.split("/").pop();
      const dirs = [...new Set([this.cwd, this.root])];
      for (const d of dirs) {
        for (const t of await guessTargets(d)) this.targets.push({ ...t, cwd: d === this.root ? undefined : d.slice(this.root.length + 1) });
      }
    }
    this.state = this.targets.length ? "ready" : "none";
    this.pick(0);
    cx.notify();

    for (const t of this.targets) {
      if (!t.status) continue;
      t.statusText = "…";
      exec("sh", ["-c", t.status], { cwd: join(this.root, t.cwd), timeout: 15000 })
        .then((r) => { t.statusText = (r.stdout.trim().split("\n")[0] || r.stderr.trim().split("\n")[0] || "（沒有輸出）").slice(0, 90); },
          (e) => { t.statusText = `（${e?.message ?? e}）`; })
        .then(() => cx.notify());
    }

    if (!this.repo) return;
    await this.readGit(git);
    cx.notify();
    if (this.git.upstream) {
      this.git.fetching = true;
      cx.notify();
      await git(["fetch", "--quiet"], 20000);
      await this.readGit(git);
      if (this.git.behind) this.pull = true;
      cx.notify();
    }
  }

  async readGit(git) {
    const [branch, sha, upstream, status] = await Promise.all([
      git(["branch", "--show-current"]),
      git(["rev-parse", "--short", "HEAD"]),
      git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
      git(["status", "--porcelain"]),
    ]);
    let ahead = 0, behind = 0;
    if (upstream) {
      const counts = await git(["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
      [ahead, behind] = (counts ?? "0 0").split(/\s+/).map(Number);
    }
    this.git = { branch, sha, upstream, ahead, behind, dirty: (status ?? "").split("\n").filter(Boolean), fetching: false };
  }

  pick(i) {
    this.at = Math.max(0, Math.min(i, this.targets.length - 1));
    const t = this.targets[this.at];
    this.include = !!t?.includeLocal;
    if (!t?.dryRun) this.dry = false;
    this.armed = false;
    this.message = null;
  }

  close() {
    closeOverlay(props().overlay);
  }

  deploy(cx) {
    const t = this.targets[this.at];
    if (!t || this.state !== "ready") return;
    if (this.dry && !t.dryRun) this.dry = false;
    const ask = t.confirm || (t.guessed && "這是猜的部署指令，還沒寫進 deploy.json");
    if (ask && !this.dry && !this.armed) {
      this.armed = true;
      this.message = { text: `${ask}。再按一次 ↵ 部署。`, level: "warn" };
      return cx.notify();
    }
    const dir = join(this.root, t.cwd);
    const git = this.repo && this.git;
    const argv = [
      "bash", RUNNER(), git ? this.repo : "", dir, t.name,
      !git || this.include ? "1" : "0", git && this.pull ? "1" : "0",
      this.dry ? "" : t.url ?? "", this.dry ? t.dryRun : t.run, this.dry ? "check" : "deploy",
    ];
    this.close();
    try {
      run("tab.new", { name: `${this.dry ? "檢查" : "部署"}：${t.name}`, folder: dir, argv });
    } catch (e) {
      notify({ title: "開不了部署分頁", body: String(e?.message ?? e), level: "error" });
    }
  }

  editConfig(cx) {
    cx.spawn(async (cx) => {
      try {
        if (this.configText == null) await writeTextFile(CONFIG(), TEMPLATE, null);
        this.close();
        run("tab.new", { name: "deploy.json", folder: appHome(), argv: ["sh", "-c", `exec "\${EDITOR:-vi}" "$1"`, "sh", CONFIG()] });
      } catch (e) {
        this.message = { text: `開不了設定檔：${e?.message ?? e}`, level: "error" };
        cx.notify();
      }
    });
  }

  // Writes the guessed targets into deploy.json as this project's entry.
  saveGuesses(cx) {
    const guesses = this.targets.filter((t) => t.guessed);
    if (!guesses.length) return;
    cx.spawn(async (cx) => {
      try {
        const old = await readTextFile(CONFIG());
        const json = old == null ? JSON.parse(TEMPLATE) : JSON.parse(old);
        let key = this.project;
        while (json[key]) key += "-2";
        json[key] = {
          path: short(this.root),
          targets: guesses.map(({ guessed, statusText, ...t }) => t),
        };
        await writeTextFile(CONFIG(), JSON.stringify(json, null, 2) + "\n", old);
        this.configText = JSON.stringify(json);
        for (const t of guesses) delete t.guessed;
        this.armed = false;
        this.message = { text: `已存進 ${short(CONFIG())}（「${key}」），按 E 可以修改。`, level: "ok" };
      } catch (e) {
        this.message = { text: `存不進去：${e?.message ?? e}`, level: "error" };
      }
      cx.notify();
    });
  }

  pill(t, id, key, text, on, onClick) {
    return h_flex()
      .id(id).gap(6).px(8).py(4).rounded(6).items_center().cursor_pointer()
      .bg(on ? t.selected : t.raised)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { onClick(); cx.notify(); })
      .child(div().text_size(10.5).text_color(t.dim).child(key))
      .child(div().text_size(11.5).text_color(on ? t.foreground : t.muted).child(`${on ? "●" : "○"} ${text}`));
  }

  row(t, target, i) {
    const on = i === this.at;
    return v_flex()
      .id(`dp-${i}`)
      .mx(4).px(10).py(6).min_h(ROW).flex_none().rounded(7).gap(2).justify_center().cursor_pointer()
      .when(on, (el) => el.bg(t.hover))
      .hover((s) => s.bg(t.hover))
      .on_click((e, cx) => {
        if (i !== this.at) this.pick(i);
        if (e.click_count >= 2) this.deploy(cx);
        cx.notify();
      })
      .child(
        h_flex().gap(8).items_center()
          .child(div().truncate().font_semibold().text_color(t.foreground).child(target.name))
          .when(!!target.guessed, (el) => el.child(div().flex_none().px(5).rounded(4).bg(t.raised).text_size(10.5).text_color(t.ansi3).child("猜的")))
          .child(div().flex_1())
          .when(!!target.url, (el) => el.child(div().flex_none().truncate().text_size(11).text_color(t.dim).child(target.url))),
      )
      .child(div().truncate().text_size(11.5).text_color(t.dim).child(`$ ${this.dry && on && target.dryRun ? target.dryRun : target.run}${target.cwd ? `   （在 ${target.cwd}）` : ""}`))
      .when(!!target.statusText, (el) => el.child(div().truncate().text_size(11.5).text_color(t.muted).child(`↳ ${target.statusText}`)));
  }

  gitLines(t) {
    const g = this.git;
    if (!this.repo) return [div().text_size(11.5).text_color(t.dim).child("不是 git repo：直接部署資料夾裡的內容。")];
    if (!g) return [div().text_size(11.5).text_color(t.dim).child("讀取 git 狀態…")];
    const sync = !g.upstream ? { text: "沒有對應的遠端分支", color: t.ansi3 }
      : g.fetching ? { text: `檢查 ${g.upstream} 中…`, color: t.dim }
      : g.behind || g.ahead
        ? { text: [g.behind && `落後 ${g.behind} 個 commit`, g.ahead && `${g.ahead} 個還沒推上去`].filter(Boolean).join("、"), color: t.ansi3 }
        : { text: `和 ${g.upstream} 同步`, color: t.ansi2 };
    const lines = [
      h_flex().gap(8).text_size(11.5).items_center()
        .child(div().text_color(t.foreground).child(`${g.branch || "（detached）"} @ ${g.sha}`))
        .child(div().truncate().text_color(sync.color).child(sync.text)),
    ];
    if (g.dirty.length) {
      const files = g.dirty.slice(0, 4).map((l) => l.slice(3).split("/").pop()).join("、") + (g.dirty.length > 4 ? ` 等 ${g.dirty.length} 個` : "");
      lines.push(div().truncate().text_size(11.5).text_color(t.ansi3).child(`本機有還沒 commit 的修改：${files}`));
    }
    return lines;
  }

  plan(t) {
    const g = this.git;
    if (!this.repo || !g) return null;
    const steps = [];
    const stash = g.dirty.length && (!this.include || this.pull);
    if (stash) steps.push("暫存本機修改");
    if (this.pull) steps.push("拉最新");
    if (stash && this.include) steps.push("放回修改");
    steps.push(this.dry ? "只檢查" : "部署");
    if (stash && !this.include) steps.push("放回修改");
    let warn = "";
    if (g.behind && !this.pull) warn = "　會部署比遠端舊的版本";
    return div().flex_none().truncate().text_size(11.5).text_color(warn ? t.ansi3 : t.dim).child(`步驟：${steps.join(" → ")}${warn}`);
  }

  render() {
    const t = theme();
    const sel = this.targets[this.at];
    const msgColor = { info: t.muted, ok: t.ansi2, warn: t.ansi3, error: t.ansi1 };

    let body;
    if (this.state === "loading") body = div().px(10).py(12).text_color(t.dim).child("讀取專案…");
    else if (this.state === "error") body = div().px(10).py(12).text_color(t.ansi1).child(this.error);
    else if (this.state === "none") {
      body = v_flex().px(10).py(12).gap(6)
        .child(div().text_color(t.muted).child(`${this.root ? short(this.root) : "這個資料夾"} 沒有設定部署方式，也猜不到。`))
        .child(div().text_size(11.5).text_color(t.dim).child(`按 E 打開 ${short(CONFIG())}，加一筆這個專案的 path 和 targets。`));
    } else {
      body = v_flex().id("dp-list").max_h(320).min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
        .children(this.targets.map((x, i) => this.row(t, x, i)));
    }

    const ready = this.state === "ready";
    const canGit = ready && !!this.repo && !!this.git;
    const hasGuess = this.targets.some((x) => x.guessed);

    return v_flex()
      .id("deploy")
      .track_focus(this.handle)
      .w_full().min_h(0).p(18).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        const n = this.targets.length;
        if (e.modifiers.platform || e.modifiers.control) return;
        if (isHelpKey(e)) { cx.stop_propagation(); return showKeys("deploy", "deploy"); }
        if (k === "escape") return this.close();
        if (k === "down" && n) this.pick((this.at + 1) % n);
        else if (k === "up" && n) this.pick((this.at + n - 1) % n);
        else if (k === "enter") return this.deploy(cx);
        else if (k === "l" && canGit) { this.include = !this.include; this.armed = false; }
        else if (k === "p" && canGit && this.git.upstream) { this.pull = !this.pull; this.armed = false; }
        else if (k === "d" && sel?.dryRun) { this.dry = !this.dry; this.armed = false; }
        else if (k === "e") return this.editConfig(cx);
        else if (k === "s" && hasGuess) return this.saveGuesses(cx);
        else return;
        if (k === "down" || k === "up") this.scroll.scroll_to_item(this.at);
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex().flex_none().items_center().gap(8)
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child(this.project ? `部署 ${this.project}` : "部署"))
          .when(!!this.root, (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim).child(short(this.root))))
          .child(div().flex_1())
          .child(div().id("dp-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc")),
      )
      .when(ready, (el) => el.child(v_flex().flex_none().gap(3).children(this.gitLines(t))))
      .child(body)
      .when(ready, (el) => el.child(
        h_flex().flex_none().gap(6).flex_wrap()
          .when(canGit, (d) => d.child(this.pill(t, "dp-include", "L", "包含本機修改", this.include, () => { this.include = !this.include; this.armed = false; })))
          .when(canGit && !!this.git.upstream, (d) => d.child(this.pill(t, "dp-pull", "P", "先拉最新", this.pull, () => { this.pull = !this.pull; this.armed = false; })))
          .when(!!sel?.dryRun, (d) => d.child(this.pill(t, "dp-dry", "D", "只檢查不部署", this.dry, () => { this.dry = !this.dry; this.armed = false; }))),
      ))
      .when(canGit, (el) => el.child(this.plan(t)))
      .when(!!sel?.confirm && !this.armed, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.ansi3).child(`⚠ ${sel.confirm}`)))
      .child(
        h_flex().flex_none().items_center().gap(10).pt(4).border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
          .child(div().flex_1().truncate().when(!!this.message, (d) => d.text_color(msgColor[this.message.level])).child(
            this.message ? this.message.text
              : ready ? `↵ ${this.dry ? "檢查" : "部署"} · ↑↓ 選目標 · E 設定檔${hasGuess ? " · S 存下猜的指令" : ""} · ? 快捷鍵` : "E 設定檔 · ? 快捷鍵",
          )),
      );
  }
}
