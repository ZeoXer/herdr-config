// file-preview: a popup that previews a file ⌘-clicked in a terminal (see link.js).
//
// Images (PNG, JPEG, GIF, SVG, HEIC, WebP, TIFF, RAW…), PDF pages, Markdown,
// code and text, CSV as a table, and anything Quick Look can draw (video
// frames, Office / iWork documents, fonts…). The preview-render helper does
// the decoding and caches PNGs under ~/.config/herdr-app/preview-cache.
//
// Keys: ←/→ PDF pages · Z fit / actual size · +/- zoom · S Markdown source · Space Quick Look ·
// ⌘O / Enter open in its app · ⌘R reveal in Finder · ⌘C copy path · Esc close.

import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView } from "gpui-base";
import { exec, home, appHome, props, closeOverlay, openOverlay, readTextFile, settings, theme, checking, notify } from "herdr";

// "?" shows this mod's keys in help-plus; Esc there comes back here.
const isHelpKey = (e) => e.key === "?" || (e.key === "/" && e.modifiers.shift && !e.modifiers.platform && !e.modifiers.control);
function showKeys(name, back) {
  openOverlay({ mod: "help-plus", kind: "dialog", width: 760, height: 0.86, props: { mod: name, back } });
  if (back) closeOverlay(props().overlay);
}

const RENDER = () => `${home()}/herdr-plugins/preview-render/bin/preview-render`;
const CACHE = "preview-cache"; // under appHome(), where image() can read
const TEXT_LIMIT = 2_000_000; // bytes of text read for a preview
const CSV_ROWS = 400;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", jsonc: "json", yml: "yaml", svelte: "html", vue: "html" };

const basename = (p) => p.split("/").pop();
const extOf = (p) => (basename(p).includes(".") ? basename(p).split(".").pop().toLowerCase() : "");

function bytes(n) {
  if (!n && n !== 0) return "";
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

function clock(sec) {
  if (sec == null) return "";
  const s = Math.round(sec), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

// A small CSV parser: quotes, escaped quotes, commas or tabs.
function parseCSV(text, sep) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length && rows.length < CSV_ROWS + 1; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export default class FilePreview extends View {
  init(_props, cx) {
    this.file = props()?.file ?? "";
    this.info = null; // preview-render's answer
    this.error = "";
    this.page = 1;
    this.zoom = null; // null = fit; else a scale of the original
    this.body = { width: 900, height: 600 };
    this.text = null; // text files: { kind: "markdown" | "code" | "csv", ... }
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(200, () => this.handle.focus());
    if (checking()) return;
    // Drop cached renders nobody has looked at for a week.
    exec("find", [`${appHome()}/${CACHE}`, "-type", "f", "!", "-name", ".open", "-atime", "+7", "-delete"], { timeout: 10000 }).catch(() => {});
    if (this.file) return this.load(cx);
    // Opened with `mod.open` (preview.sh): the path it left in preview-cache/.open.
    cx.spawn(async (cx) => {
      this.file = ((await readTextFile(`${appHome()}/${CACHE}/.open`).catch(() => null)) ?? "").trim();
      if (this.file) this.load(cx);
      else this.error = "No file to preview";
      cx.notify();
    });
  }

  close() {
    this.code?.release?.();
    closeOverlay(props().overlay);
  }

  load(cx) {
    const file = this.file, page = this.page;
    cx.spawn(async (cx) => {
      try {
        const r = await exec(RENDER(), [file, "--out", `${appHome()}/${CACHE}`, "--page", String(page), "--max", "2400"], { timeout: 30000 });
        if (r.code !== 0) throw new Error((r.stderr || "preview-render failed").trim());
        const info = JSON.parse(r.stdout.trim().split("\n").pop());
        if (file !== this.file || page !== this.page) return;
        this.info = info;
        this.error = info.error ?? "";
        if (info.kind === "text" && !this.text) await this.loadText(info);
      } catch (e) {
        const msg = String(e?.message ?? e);
        this.error = /ENOENT|No such file|not found/i.test(msg)
          ? "preview-render isn't built: run ./install.sh file-preview in herdr-config"
          : msg;
      }
      cx.notify();
    });
  }

  async loadText(info) {
    if (info.bytes > TEXT_LIMIT * 4) {
      this.error = `Too large to preview as text (${bytes(info.bytes)})`;
      return;
    }
    let text = (await readTextFile(this.file)) ?? "";
    const truncated = text.length > TEXT_LIMIT;
    if (truncated) text = text.slice(0, TEXT_LIMIT);
    const ext = extOf(this.file);
    if (ext === "md" || ext === "markdown" || ext === "mdx") {
      this.text = { kind: "markdown", value: text };
    } else if (ext === "csv" || ext === "tsv") {
      this.text = { kind: "csv", rows: parseCSV(text, ext === "tsv" ? "\t" : ","), truncated };
    } else {
      if (ext === "json") {
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch {}
      }
      const t = theme();
      this.code = EditorState.new({
        language: LANG[ext] ?? (ext || "txt"), readonly: true,
        value: truncated ? text + "\n… (file truncated)" : text,
        syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
      });
      this.text = { kind: "code" };
    }
  }

  // ---------------------------------------------------------------- actions

  run(cmd, args, done) {
    exec(cmd, args, { timeout: 10000 }).then(() => done && notify({ title: done, level: "success", timeout: 1500 })).catch(() => {});
  }
  quickLook() { this.run("qlmanage", ["-p", this.file]); }
  openApp() { this.run("open", [this.file]); this.close(); }
  reveal() { this.run("open", ["-R", this.file]); this.close(); }
  copyPath() { this.run("sh", ["-c", 'printf %s "$1" | pbcopy', "sh", this.file], "Path copied"); }

  // Markdown: the rendered page, or its source in the code view.
  toggleSource() {
    this.text.source = !this.text.source;
    if (this.text.source && !this.code) {
      const t = theme();
      this.code = EditorState.new({ language: "markdown", readonly: true, value: this.text.value,
        syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
    }
  }

  goPage(delta, cx) {
    const pages = this.info?.pages ?? 1;
    const next = Math.max(1, Math.min(pages, this.page + delta));
    if (next === this.page) return;
    this.page = next;
    this.load(cx);
  }

  onKey(e, cx) {
    const k = e.key, cmd = e.modifiers.platform || e.modifiers.control;
    if (isHelpKey(e)) { cx.stop_propagation(); return showKeys("file-preview", "file-preview"); }
    if (k === "escape") return this.close();
    if (cmd && k === "o") this.openApp();
    else if (k === "enter") this.openApp();
    else if (cmd && k === "r") this.reveal();
    else if (cmd && k === "c") this.copyPath();
    else if (k === "s" && !cmd && this.text?.kind === "markdown") this.toggleSource();
    else if (k === "space" && this.text?.kind !== "code") this.quickLook();
    else if ((k === "right" || k === "pagedown") && this.info?.kind === "pdf") this.goPage(1, cx);
    else if ((k === "left" || k === "pageup") && this.info?.kind === "pdf") this.goPage(-1, cx);
    else if (k === "z" && this.drawable()) this.zoom = this.zoom ? null : 1;
    else if ((k === "=" || k === "+") && this.drawable()) this.zoom = Math.min(8, (this.zoom ?? this.fitScale()) * 1.25);
    else if (k === "-" && this.drawable()) this.zoom = Math.max(0.05, (this.zoom ?? this.fitScale()) / 1.25);
    else if (k === "0" && this.drawable()) this.zoom = null;
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // ---------------------------------------------------------------- drawing

  drawable() {
    const i = this.info;
    return !!(i?.image && (i.kind === "image" || i.kind === "pdf"));
  }

  natural() {
    const i = this.info;
    return { w: i?.width || 800, h: i?.height || 600 };
  }

  // Fit inside the body with a margin; small images aren't blown up past 2×.
  fitScale() {
    const { w, h } = this.natural();
    const pad = 32;
    return Math.min((this.body.width - pad) / w, (this.body.height - pad) / h, this.info?.kind === "pdf" ? 4 : 2);
  }

  meta() {
    const i = this.info;
    if (!i) return "";
    const parts = [i.type];
    if (i.width && i.height && i.kind !== "pdf") parts.push(`${i.width}×${i.height}`);
    if (i.duration) parts.push(clock(i.duration));
    parts.push(bytes(i.bytes));
    return parts.filter(Boolean).join(" · ");
  }

  button(id, label, hint, onClick) {
    const t = theme();
    return h_flex().id(id).gap(5).items_center().px(8).h(24).rounded(5).text_size(12).text_color(t.muted)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { onClick(cx); cx.notify(); })
      .child(label)
      .when(!!hint, (el) => el.child(div().text_size(11).text_color(t.dim).child(hint)));
  }

  header() {
    const t = theme();
    const i = this.info;
    const pdf = i?.kind === "pdf" && (i.pages ?? 1) > 1;
    return h_flex().h(46).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(14).font_semibold().text_color(t.foreground).truncate().child(basename(this.file)))
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(this.meta() || this.file)))
      .when(pdf, (el) => el.child(h_flex().gap(2).items_center()
        .child(this.button("pg-prev", "‹", null, (cx) => this.goPage(-1, cx)))
        .child(div().text_size(12).text_color(t.muted).child(`${this.page} / ${i.pages}`))
        .child(this.button("pg-next", "›", null, (cx) => this.goPage(1, cx)))))
      .when(this.text?.kind === "markdown", (el) => el.child(
        this.button("md-source", this.text.source ? "Rendered" : "Source", "S", () => this.toggleSource())))
      .when(this.drawable(), (el) => el.child(
        this.button("zoom", this.zoom ? `${Math.round(this.zoom * 100)}%` : "Fit", "Z", () => { this.zoom = this.zoom ? null : 1; })))
      .child(this.button("ql", "Quick Look", "␣", () => this.quickLook()))
      .child(this.button("open", "Open", "⌘O", () => this.openApp()))
      .child(this.button("reveal", "Finder", "⌘R", () => this.reveal()))
      .child(this.button("copy", "Copy path", "⌘C", () => this.copyPath()))
      .child(this.button("keys", "?", null, () => showKeys("file-preview", "file-preview")));
  }

  // A checkerboard-ish backdrop so transparent images read as transparent.
  imageView() {
    const t = theme();
    const { w, h } = this.natural();
    const s = this.zoom ?? this.fitScale();
    const dw = Math.max(1, Math.round(w * s)), dh = Math.max(1, Math.round(h * s));
    const img = image(`${CACHE}/${this.info.image}`).w(dw).h(dh).flex_none();
    const framed = div().flex_none().rounded(4).overflow_hidden().bg(this.info.kind === "pdf" ? "#ffffff" : t.raised)
      .border(1).border_color(t.border).child(img);
    const bigger = dw > this.body.width - 16 || dh > this.body.height - 16;
    return div().id("canvas").size_full().overflow_scroll()
      .on_click((e, cx) => { if (e.click_count >= 2) { this.zoom = this.zoom ? null : 1; cx.notify(); } })
      .child(h_flex().min_w_full().min_h_full().p(bigger ? 8 : 16).items_center().justify_center().child(framed));
  }

  csvView() {
    const t = theme();
    const rows = this.text.rows;
    const widths = [];
    for (const r of rows.slice(0, 60)) r.forEach((c, i) => { widths[i] = Math.min(260, Math.max(widths[i] ?? 40, c.length * 7.2 + 18)); });
    const row = (r, i) => h_flex().flex_none().border_b(1).border_color(t.border).when(i === 0 || i % 2 === 0, (el) => el.bg(i === 0 ? t.raised : t.surface))
      .children(widths.map((w, j) => div().w(w).flex_none().px(8).py(4).truncate()
        .text_color(i === 0 ? t.foreground : t.muted).when(i === 0, (el) => el.font_semibold()).child(r[j] ?? "")));
    return v_flex().id("csv").size_full().overflow_scroll().text_size(12)
      .children(rows.map(row))
      .when(rows.length > CSV_ROWS, (el) => el.child(div().p(10).text_color(t.dim).child(`First ${CSV_ROWS} rows shown`)));
  }

  bodyView() {
    const t = theme();
    if (this.error && !this.info?.image && !this.text) {
      return v_flex().size_full().items_center().justify_center().gap(6)
        .child(div().text_size(13).text_color(t.ansi1).child(this.error))
        .child(div().text_size(12).text_color(t.dim).child("Space: Quick Look · ⌘O: open in its app"));
    }
    if (!this.info) {
      return v_flex().size_full().items_center().justify_center()
        .child(div().text_size(13).text_color(t.dim).frames(["Loading ·", "Loading ··", "Loading ···"], 300));
    }
    if (this.text?.kind === "markdown" && this.text.source && this.code) {
      const f = settings();
      return Editor.new(this.code).font_family(f.font_family).text_size(f.font_size).size_full();
    }
    if (this.text?.kind === "markdown") {
      // Reading mode: one centered column at a comfortable measure.
      const col = Math.min(760, this.body.width - 64);
      return div().id("md").size_full().overflow_y_scrollbar()
        .child(h_flex().w_full().justify_center().py(28)
          .child(div().w(col).flex_none().text_size(15).text_color(t.foreground)
            .child(TextView.markdown("md-view", this.text.value))));
    }
    if (this.text?.kind === "csv") return this.csvView();
    if (this.text?.kind === "code" && this.code) {
      const f = settings();
      return Editor.new(this.code).font_family(f.font_family).text_size(f.font_size).size_full();
    }
    if (this.drawable()) return this.imageView();
    // Media and everything Quick Look draws: its thumbnail, with how to see the real thing.
    return v_flex().size_full().items_center().justify_center().gap(14)
      .when(!!this.info.image, (el) => {
        const box = Math.min(this.body.width - 80, this.body.height - 120, 520);
        return el.child(image(`${CACHE}/${this.info.image}`).w(box).h(box).flex_none());
      })
      .child(div().text_size(12).text_color(t.dim).child(
        this.info.kind === "media" ? "Space: play in Quick Look · ⌘O: open in its app" : "Space: Quick Look · ⌘O: open in its app"));
  }

  render(cx) {
    const t = theme();
    return v_flex().id("file-preview").size_full().bg(t.popover).track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(this.header())
      .child(div().id("body").flex_1().min_h(0).relative()
        .on_size_change((size, cx) => {
          if (Math.abs(size.width - this.body.width) > 1 || Math.abs(size.height - this.body.height) > 1) {
            this.body = size;
            cx.notify();
          }
        })
        .child(this.bodyView()));
  }
}
