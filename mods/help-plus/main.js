// help-plus: every shortcut in one place (⌘/).
//
// "我的 mods" lists each mod that ships a hotkeys.json (any folder under
// ~/.config/herdr-app/mods), with the global key that opens it (from keys.json)
// and the keys that work inside it. Below that, the rest of keys.json, grouped.
// Type to filter.
//
// A mod's own "?" opens this with props {mod, back}: only that mod's card, and
// Esc reopens the mod it came from (mod.open back).
//
// hotkeys.json: { "title": "…", "about": "…", "keys": [["⌘E", "開 shell"], …] }

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { keys, props, closeOverlay, theme, window, appHome, run, checking } from "herdr";
import * as fs from "fs/promises";

const GROUPS = [
  ["空間", /^space\./],
  ["分頁", /^tab\./],
  ["窗格", /^pane\./],
  ["Agent", /^agent\./],
  ["終端機", /^terminal\.|^send$/],
  ["版面", /^layout\./],
  ["打開", /^mod\.open$/],
  ["縮放", /^app\.zoom/],
  ["App / 視窗", /./],
];

const NAMES = {
  "app.quit": "結束 Herdr", "app.hide": "隱藏", "app.hide_others": "隱藏其他 App",
  "window.minimize": "縮到 Dock", "tab.new": "新分頁", "tab.close": "關閉分頁",
  "tab.next": "下一個分頁", "tab.prev": "上一個分頁", "tab.select": "切到分頁", "tab.rename": "重新命名分頁",
  "space.next": "下一個空間", "space.prev": "上一個空間", "space.new": "新空間",
  "space.select": "切到空間", "space.rename": "重新命名空間",
  "agent.next": "下一個 agent", "agent.prev": "上一個 agent",
  "layout.switch": "切換版面", "layout.toggle": "顯示 / 隱藏",
  "app.palette": "指令面板", "app.settings": "設定", "app.help": "內建快捷鍵說明",
  "pane.split": "分割窗格", "pane.close": "關閉窗格", "pane.zoom": "放大窗格",
  "pane.go": "移到窗格", "pane.swap": "交換窗格",
  "app.zoom_in": "放大", "app.zoom_out": "縮小", "app.zoom_reset": "恢復大小",
  "terminal.search": "搜尋", "terminal.select_all": "全選", "terminal.copy": "複製", "terminal.paste": "貼上",
  "terminal.paste_image": "貼上圖片",
  "mod.open": "打開",
};
const SENDS = {
  "\u001bb": "游標往左一個字", "\u001bf": "游標往右一個字", "\u0017": "刪掉前一個字",
  "\u0001": "游標到行首", "\u0005": "游標到行尾", "\u0015": "刪到行首",
};
const MOD_NAMES = { picker: "快速切換（picker）" };
const ARGS = { left: "←", right: "→", up: "↑", down: "↓", sidebar: "側邊欄" };

const KEY = {
  left: "←", right: "→", up: "↑", down: "↓", enter: "↵", tab: "⇥", escape: "Esc",
  space: "Space", backspace: "⌫", delete: "⌦", pageup: "PgUp", pagedown: "PgDn", home: "Home", end: "End",
};

// "cmd-shift-d" → "⌘⇧D"; chords are space separated.
export function shortcut(spec, mac = true) {
  const mods = mac
    ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "Fn" }
    : { ctrl: "Ctrl+", alt: "Alt+", shift: "Shift+", cmd: "Super+", fn: "Fn+" };
  const order = ["ctrl", "alt", "shift", "cmd", "fn"];
  return String(spec ?? "").split(/\s+/).filter(Boolean).map((stroke) => {
    let key;
    let rest = stroke;
    if (stroke === "-" || stroke.endsWith("--")) { key = "-"; rest = stroke.slice(0, -2); }
    const parts = rest ? rest.split("-") : [];
    if (key === undefined) key = parts.pop() ?? "";
    const held = new Set(parts.map((p) => ({ super: "cmd", win: "cmd", secondary: mac ? "cmd" : "ctrl" })[p.toLowerCase()] ?? p.toLowerCase()));
    const k = KEY[key.toLowerCase()] ?? (key.length === 1 ? key.toUpperCase() : key.toUpperCase());
    return order.filter((m) => held.has(m)).map((m) => mods[m]).join("") + k;
  }).join(" ");
}

function parseAction(action) {
  if (typeof action === "string" && action.startsWith("{")) {
    try { const o = JSON.parse(action); return { name: o.command, arg: null, args: o.args }; } catch { /* plain */ }
  }
  if (typeof action === "object" && action) return { name: action.command, arg: null, args: action.args };
  const s = String(action);
  if (s.startsWith("send:")) return { name: "send", arg: s.slice(5) };
  const i = s.indexOf(":");
  return i < 0 ? { name: s, arg: null } : { name: s.slice(0, i), arg: s.slice(i + 1) };
}

function describe(action, titles) {
  const a = parseAction(action);
  if (a.name === "send") return SENDS[a.arg] ?? `輸入 ${JSON.stringify(a.arg)}`;
  if (a.name === "mod.open") return `打開 ${MOD_NAMES[a.arg] ?? titles[a.arg] ?? a.arg}`;
  const base = NAMES[a.name] ?? a.name.replace(/[._]/g, " ");
  if (a.args?.name) return `${base}：${a.args.name}`;
  if (a.arg) return `${base} ${ARGS[a.arg] ?? a.arg}`;
  return base;
}

async function loadMods() {
  const dir = `${appHome()}/mods`;
  let names = [];
  try { names = await fs.readdir(dir); } catch { return { cards: [], titles: {} }; }
  const cards = [];
  const titles = {};
  await Promise.all(names.map(async (name) => {
    let manifest = null;
    try { manifest = JSON.parse(await fs.readFile(`${dir}/${name}/mod.json`, "utf8")); } catch { return; }
    let hk = null;
    try { hk = JSON.parse(await fs.readFile(`${dir}/${name}/hotkeys.json`, "utf8")); } catch { /* none */ }
    titles[name] = hk?.title ?? manifest?.title ?? name;
    if (hk) cards.push({ name, title: hk.title ?? name, about: hk.about ?? "", keys: hk.keys ?? [] });
  }));
  return { cards, titles };
}

export default class HelpPlus extends View {
  init(_props, cx) {
    this.only = props()?.mod ?? null;
    this.back = props()?.back ?? null;
    this.filter = "";
    this.cards = null;
    this.titles = {};
    // Which "我的 mods" cards are expanded (remembered). Filtering or the single-mod view shows them open.
    try { this.expanded = new Set(JSON.parse(localStorage.getItem("help-plus.expanded") ?? "[]")); } catch { this.expanded = new Set(); }
    this.input = InputState.new({ placeholder: "打字篩選…（按鍵或說明）" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    this.input.focus();
    cx.timer.after(400, () => this.input.focus());
    this.handle = cx.focus_handle();
    if (checking()) { this.cards = [{ name: "sample", title: "Sample", about: "check", keys: [["⌘E", "x"]] }]; this.expanded.add("sample"); return; }
    cx.spawn(async (cx) => {
      const { cards, titles } = await loadMods();
      this.cards = cards;
      this.titles = titles;
      cx.notify();
    });
  }

  close() {
    const back = this.back;
    closeOverlay(props().overlay);
    if (back) run("mod.open", { name: back });
  }

  toggle(name, cx) {
    if (this.expanded.has(name)) this.expanded.delete(name); else this.expanded.add(name);
    localStorage.setItem("help-plus.expanded", JSON.stringify([...this.expanded]));
    cx.notify();
  }

  setAll(open, names, cx) {
    this.expanded = new Set(open ? names : []);
    localStorage.setItem("help-plus.expanded", JSON.stringify([...this.expanded]));
    cx.notify();
  }

  showAll(cx) {
    this.only = null;
    this.back = null;
    cx.notify();
  }

  render(cx) {
    const t = theme();
    const mac = window()?.platform !== "windows" && window()?.platform !== "linux";
    const f = this.filter.trim().toLowerCase();
    const hit = (...s) => !f || s.some((x) => String(x ?? "").toLowerCase().includes(f));

    const bindings = keys().map((k) => ({ ...k, a: parseAction(k.action), shortcut: shortcut(k.keys, mac) }));
    const openKeys = {};
    for (const b of bindings) {
      if (b.a.name === "mod.open" && b.a.arg) (openKeys[b.a.arg] ??= []).push(b.shortcut);
    }

    // My mods: those with hotkeys.json, opened-by-key first (keys.json order), then the rest by title.
    const keyOrder = Object.keys(openKeys);
    const rank = (c) => { const i = keyOrder.indexOf(c.name); return i < 0 ? 1000 : i; };
    const cards = (this.cards ?? [])
      .filter((c) => !this.only || c.name === this.only)
      .sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title))
      .map((c) => {
        const open = (openKeys[c.name] ?? []).join(" / ");
        const whole = hit(c.title, c.name, c.about, open);
        const rows = whole ? c.keys : c.keys.filter(([k, d]) => hit(k, d));
        return { ...c, open, rows, show: whole || rows.length > 0 };
      })
      .filter((c) => c.show);

    // Everything else in keys.json.
    const mine = new Set((this.cards ?? []).map((c) => c.name));
    const rest = this.only ? [] : bindings
      .filter((b) => !(b.a.name === "mod.open" && mine.has(b.a.arg)))
      .map((b) => ({ ...b, label: describe(b.action, this.titles) }))
      .filter((b) => hit(b.shortcut, b.keys, b.label, b.section));
    const seen = new Set();
    const groups = GROUPS.map(([name, re]) => [name, rest.filter((b) => !seen.has(b) && re.test(b.a.name) && (seen.add(b) || true))])
      .filter(([, rows]) => rows.length);

    const keyCell = (text) => div().w(150).flex_none().text_color(t.accent).font_medium().child(text);
    const row = (id, k, d) => h_flex().id(id).min_h(26).px(8).rounded(6).items_center().gap(8)
      .hover((s) => s.bg(t.hover))
      .child(keyCell(k))
      .child(div().flex_1().min_w(0).text_color(t.foreground).child(d));

    const forced = !!f || !!this.only;
    const card = (c) => {
      const open = forced || this.expanded.has(c.name);
      return v_flex().gap(2).px(10).py(6).rounded(10).border_1().border_color(t.border).bg(t.background)
      .child(h_flex().id(`hp-head-${c.name}`).items_center().gap(8).px(8).py(2).rounded(6)
        .when(!forced, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.toggle(c.name, cx)))
        .child(div().w(10).flex_none().text_color(t.dim).child(forced ? "" : open ? "▾" : "▸"))
        .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child(c.title))
        .when(!!c.open, (el) => el.child(div().px(6).py(1).rounded(5).bg(t.raised).text_size(11.5).text_color(t.accent).child(c.open)))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(c.about))
        .when(!open && c.rows.length > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`${c.rows.length} 個鍵`))))
      .when(open, (el) => el.pb(10).children(c.rows.map(([k, d], i) => row(`hp-${c.name}-${i}`, k, d))));
    };

    const names = cards.map((c) => c.name);
    const allOpen = names.length > 0 && names.every((n) => this.expanded.has(n));
    const mineHeading = h_flex().items_center().pt(4)
      .child(div().flex_1().text_size(11.5).font_medium().text_color(t.dim).child("我的 mods"))
      .when(!forced, (el) => el.child(div().id("hp-all-toggle").px(6).py(1).rounded(5).text_size(11).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.setAll(!allOpen, names, cx))
        .child(allOpen ? "全部收合" : "全部展開")));

    const heading = (text) => div().pt(4).text_size(11.5).font_medium().text_color(t.dim).child(text);

    let body;
    if (this.cards === null) body = [div().text_color(t.dim).child("載入中…")];
    else if (!cards.length && !groups.length) body = [div().text_color(t.dim).child("沒有符合的快捷鍵。")];
    else {
      body = [];
      if (cards.length) body.push(mineHeading, ...cards.map(card));
      for (const [name, rows] of groups) {
        body.push(heading(`Herdr · ${name}`));
        body.push(v_flex().gap(1).children(rows.map((b, i) =>
          row(`hp-k-${name}-${i}`, b.shortcut + (b.section !== "global" ? `  (${b.section})` : ""), b.label))));
      }
    }

    const title = this.only ? `${this.titles[this.only] ?? this.only} · 快捷鍵` : "快捷鍵";
    return v_flex()
      .id("help-plus")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.close();
        // "?" again closes the single-mod view (back to the mod); typing it in the filter is fine otherwise.
        if (this.only && !this.filter && (k === "?" || (k === "/" && e.modifiers.shift))) {
          cx.stop_propagation();
          return this.close();
        }
      })
      .size_full().min_h(0).p(18).gap(12).bg(t.popover).text_size(12.5)
      .child(h_flex().h(22).items_center().gap(10)
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child(title))
        .child(div().flex_1().truncate().text_size(11).text_color(t.dim)
          .child(this.only ? (this.back ? "Esc 回到剛剛的畫面" : "") : "⌘/ 開關 · 點 mod 標題收合 / 展開 · 在各 mod 裡按 ? 只看那個 mod"))
        .when(!!this.only, (el) => el.child(div().id("hp-all").px(8).py(2).rounded(5).text_size(11).text_color(t.muted).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.showAll(cx)).child("全部快捷鍵")))
        .child(div().id("hp-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc")))
      .child(Input.new(this.input).h(34).flex_none().px(10).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .child(v_flex().id("hp-list").flex_1().min_h(0).overflow_y_scrollbar().gap(8).pr(4).children(body));
  }
}
