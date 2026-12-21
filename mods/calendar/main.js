// Calendar: a big popup (⌘⇧C) with the Mac's calendars (Google, iCloud, …
// whatever System Settings > Internet Accounts has). Week, day and month views;
// click an event for its details, a Join button for Meet/Zoom/Teams links and
// "Open in Calendar". Events come from the HerdrCalendar.app helper (EventKit),
// launched with `open` so macOS asks for calendar access in its own name.
//
// Keys: ←/→ or h/l move · t today · d/w/m day/week/month · j join the next
// meeting · r reload · s Sunday/Monday weeks · Esc closes details, then the popup.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Scrollbar } from "gpui-base";
import { exec, theme, props, closeOverlay, openOverlay, notify, home, readTextFile, checking } from "herdr";

// "?" shows this mod's keys in help-plus; Esc there comes back here.
const isHelpKey = (e) => e.key === "?" || (e.key === "/" && e.modifiers.shift && !e.modifiers.platform && !e.modifiers.control);
function showKeys(name, back) {
  openOverlay({ mod: "help-plus", kind: "dialog", width: 760, height: 0.86, props: { mod: name, back } });
  if (back) closeOverlay(props().overlay);
}

const HOUR = 46;          // px per hour in day/week views
const DAY = 86400000;
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const MEETING = /https?:\/\/(?:meet\.google\.com\/[a-z0-9-]+|[\w.-]*zoom\.us\/(?:j|my|w)\/[^\s<>"')]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s<>"')]+|teams\.live\.com\/meet\/[^\s<>"')]+|[\w.-]*webex\.com\/[^\s<>"')]+)/i;

// Kept across openings (module scope lives while this source version does),
// so the popup shows the last data at once and refreshes behind it.
const cache = { data: null };

// ---- dates -------------------------------------------------------------------

const sod = (t) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const addDays = (t, n) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime(); };
const pad = (n) => String(n).padStart(2, "0");
const hm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const md = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
const weekdayOf = (t) => WEEKDAYS[new Date(t).getDay()];

function weekStartOf(t, ws) {
  const d = new Date(t);
  return addDays(sod(t), -((d.getDay() - ws + 7) % 7));
}

function isoWeek(t) {
  const d = new Date(t);
  const th = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const jan4 = new Date(th.getFullYear(), 0, 4);
  return 1 + Math.round(((th - jan4) / DAY - 3 + ((jan4.getDay() + 6) % 7)) / 7);
}

function until(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return "現在";
  if (m < 60) return `${m} 分鐘後`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} 小時 ${m % 60} 分後` : `${h} 小時後`;
  return `${Math.round(h / 24)} 天後`;
}

function alpha(hex, a) {
  const h = /^#([0-9a-f]{6})/i.exec(hex ?? "");
  return `#${h ? h[1] : "888888"}${Math.round(a * 255).toString(16).padStart(2, "0")}`;
}

function meetingLink(e) {
  for (const s of [e.url, e.location, e.notes]) {
    const m = s && MEETING.exec(s);
    if (m) return m[0];
  }
  return null;
}

// Lays out a day's timed events side by side where they overlap.
function columns(list) {
  const out = [];
  let cluster = [], end = -Infinity;
  const flush = () => {
    const cols = [];
    for (const ev of cluster) {
      let c = cols.findIndex((last) => last <= ev.s);
      if (c < 0) { c = cols.length; cols.push(0); }
      cols[c] = ev.e;
      ev.col = c;
    }
    for (const ev of cluster) { ev.cols = cols.length; out.push(ev); }
    cluster = [];
  };
  for (const ev of list.sort((a, b) => a.s - b.s || b.e - a.e)) {
    if (ev.s >= end && cluster.length) { flush(); end = -Infinity; }
    cluster.push(ev);
    end = Math.max(end, ev.e);
  }
  if (cluster.length) flush();
  return out;
}

// ---- the popup -------------------------------------------------------------------

export default class Calendar extends View {
  init(_props, cx) {
    this.view = localStorage.getItem("view") ?? "week";
    this.ws = Number(localStorage.getItem("weekStart") ?? 0);
    try { this.hidden = new Set(JSON.parse(localStorage.getItem("hidden") ?? "[]")); } catch { this.hidden = new Set(); }
    this.anchor = sod(Date.now());
    this.now = Date.now();
    this.data = cache.data;
    this.loading = false;
    this.error = null;
    this.sel = null;
    this.message = null;
    this.scrolled = false;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    if (checking()) return this.fixture();
    this.app = `${home()}/herdr-plugins/calendar-helper/bin/HerdrCalendar.app`;
    this.load(cx);
    cx.timer.every(30000, (cx) => {
      this.now = Date.now();
      if (this.data && this.now - this.data.generated > 5 * 60000) this.load(cx);
      cx.notify();
    });
  }

  // Sample data so `herdr-app check` renders events, overlaps and details.
  fixture() {
    const d = sod(Date.now()), H = 3600000;
    const ev = (id, cal, title, s, e, extra) => ({ id, uid: id, title, start: s, end: e, allDay: false, calendar: cal,
      status: "confirmed", recurring: false, attendees: [], declined: false, ...extra });
    this.data = {
      access: "full", from: addDays(d, -40), to: addDays(d, 40), generated: Date.now(),
      calendars: [{ id: "a", title: "me@gmail.com", color: "#3f8cff", source: "Google" }, { id: "b", title: "台灣節日", color: "#cb30e0", source: "Subscribed Calendars" }],
      events: [
        ev("1", "a", "Standup", d + 9.5 * H, d + 10 * H, { meet: "https://meet.google.com/abc-defg-hij", attendees: [{ name: "Me", status: "accepted", me: true }, { name: "Bo", status: "declined", me: false }] }),
        ev("2", "a", "Design review", d + 9.75 * H, d + 11 * H, { location: "Room 3", notes: "Agenda: things" }),
        ev("3", "a", "Lunch", d + 12 * H, d + 13 * H, { declined: true }),
        ev("4", "b", "冬至", d, addDays(d, 1), { allDay: true }),
        ev("5", "a", "Late", d + 23 * H, addDays(d, 1) + 1 * H),
      ],
    };
    this.data.cal = Object.fromEntries(this.data.calendars.map((c) => [c.id, c]));
    this.select(this.data.events[0]);
  }

  // The visible range, [from, to).
  range() {
    if (this.view === "day") return [this.anchor, addDays(this.anchor, 1)];
    if (this.view === "week") { const s = weekStartOf(this.anchor, this.ws); return [s, addDays(s, 7)]; }
    const d = new Date(this.anchor);
    const s = weekStartOf(new Date(d.getFullYear(), d.getMonth(), 1).getTime(), this.ws);
    return [s, addDays(s, 42)];
  }

  load(cx, force, refresh) {
    if (this.loading || checking()) return;
    const [from, to] = this.range();
    const d = this.data;
    if (!force && d && d.from <= from && d.to >= to && Date.now() - d.generated < 5 * 60000) return;
    // Load a margin around the view so moving a week or two needs no reload.
    const lo = Math.min(from, addDays(sod(Date.now()), -14), addDays(from, -14));
    const hi = Math.max(to, addDays(to, 28));
    this.loading = true;
    cx.spawn(async (cx) => {
      const out = `${home()}/.cache/herdr-calendar/events-${Date.now()}.json`;
      try {
        const r = await exec("open", ["-g", "-n", "-W", "-a", this.app, "--args",
          "--from", String(Math.floor(lo / 1000)), "--to", String(Math.ceil(hi / 1000)), "--out", out, ...(refresh ? ["--refresh"] : [])], { timeout: 120000 });
        if (r.code !== 0) throw new Error((r.stderr || "HerdrCalendar.app didn't start").trim() + "\nRun herdr-config/install.sh calendar to build it.");
        // A quick run can exit before `open -W` sees it ("Unable to block on
        // application"), so `open` may return before the file exists: wait for it.
        let text = null;
        for (let i = 0; i < 300 && !text; i++) {
          text = await readTextFile(out).catch(() => null);
          if (!text) await exec("sleep", ["0.1"]).catch(() => {});
        }
        if (!text) throw new Error("The helper wrote nothing.");
        const data = JSON.parse(text);
        exec("rm", ["-f", out]).catch(() => {});
        data.cal = Object.fromEntries((data.calendars ?? []).map((c) => [c.id, c]));
        for (const e of data.events ?? []) e.meet = meetingLink(e);
        this.data = cache.data = data;
        this.error = data.error ?? null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  close() { closeOverlay(props().overlay); }

  move(by, cx) {
    if (this.view === "day") this.anchor = addDays(this.anchor, by);
    else if (this.view === "week") this.anchor = addDays(this.anchor, 7 * by);
    else { const d = new Date(this.anchor); this.anchor = new Date(d.getFullYear(), d.getMonth() + by, 1).getTime(); }
    this.load(cx);
  }

  setView(v, cx) {
    this.view = v;
    localStorage.setItem("view", v);
    this.scrolled = false;
    this.load(cx);
  }

  today(cx) {
    this.anchor = sod(Date.now());
    this.scrolled = false;
    this.load(cx);
  }

  toggleCal(id) {
    if (this.hidden.has(id)) this.hidden.delete(id); else this.hidden.add(id);
    localStorage.setItem("hidden", JSON.stringify([...this.hidden]));
    if (this.sel && this.hidden.has(this.selected()?.calendar)) this.sel = null;
  }

  events() {
    return (this.data?.events ?? []).filter((e) => !this.hidden.has(e.calendar));
  }

  selected() {
    return this.sel && (this.data?.events ?? []).find((e) => e.id === this.sel && e.start === this.selStart);
  }

  select(e) {
    this.sel = e ? e.id : null;
    this.selStart = e?.start;
  }

  color(e) {
    return this.data?.cal?.[e.calendar]?.color ?? theme().accent;
  }

  nextMeeting() {
    const now = this.now;
    return this.events().find((e) => !e.allDay && !e.declined && e.status !== "canceled" && e.end > now && e.start - now < 12 * 3600000);
  }

  openUrl(url) {
    exec("open", [url], { timeout: 5000 }).then((r) => {
      if (r.code !== 0) notify({ title: "Couldn't open", body: (r.stderr || url).trim(), level: "error" });
    }, () => {});
  }

  openInCalendar(e) {
    this.openUrl(`ical://ekevent/${encodeURIComponent(e.id)}?method=show&options=more`);
  }

  copy(text, label, cx) {
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", 'printf %s "$1" | pbcopy', "sh", text], { timeout: 5000 }).catch(() => null);
      this.message = r?.code === 0 ? `已複製${label}` : "複製失敗";
      cx.notify();
    });
  }

  // ---- pieces ----

  button(t, id, label, onClick, on) {
    return div().id(id).px(9).py(3).rounded(6).text_size(12).cursor_pointer().flex_none()
      .text_color(on ? t.accent_foreground : t.foreground).bg(on ? t.accent : t.raised)
      .hover((s) => (on ? s : s.bg(t.selected)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
      .child(label);
  }

  title() {
    const [from, to] = this.range();
    const a = new Date(this.anchor);
    if (this.view === "month") return `${a.getFullYear()} 年 ${a.getMonth() + 1} 月`;
    if (this.view === "day") return `${a.getFullYear()} 年 ${a.getMonth() + 1} 月 ${a.getDate()} 日 週${weekdayOf(this.anchor)}`;
    const b = new Date(to - 1);
    const f = new Date(from);
    const span = f.getMonth() === b.getMonth() ? `${f.getMonth() + 1} 月 ${f.getDate()}–${b.getDate()} 日`
      : `${f.getMonth() + 1}/${f.getDate()} – ${b.getMonth() + 1}/${b.getDate()}`;
    return `${f.getFullYear()} 年 ${span}`;
  }

  header(t) {
    return h_flex().items_center().gap(6).flex_none()
      .child(div().text_size(17).font_semibold().text_color(t.foreground).mr(6).child(this.title()))
      .when(this.view !== "month", (el) => el.child(div().text_size(11.5).text_color(t.dim).mr(6).child(`第 ${isoWeek(this.anchor)} 週`)))
      .child(this.button(t, "c-prev", "‹", (cx) => this.move(-1, cx)))
      .child(this.button(t, "c-today", "今天", (cx) => this.today(cx)))
      .child(this.button(t, "c-next", "›", (cx) => this.move(1, cx)))
      .when(this.loading, (el) => el.child(div().ml(6).text_size(12).text_color(t.dim).frames(["◐", "◓", "◑", "◒"], 120)))
      .child(div().flex_1())
      .child(this.button(t, "c-day", "日", (cx) => this.setView("day", cx), this.view === "day"))
      .child(this.button(t, "c-week", "週", (cx) => this.setView("week", cx), this.view === "week"))
      .child(this.button(t, "c-month", "月", (cx) => this.setView("month", cx), this.view === "month"))
      .child(div().id("c-esc").ml(6).px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc"));
  }

  // Google accounts among the calendar sources, by email: the source's own title
  // when it is one, else the account's primary calendar (titled with the email).
  accounts() {
    const by = new Map();
    for (const c of this.data?.calendars ?? []) {
      if (/^(Default|Other|Subscribed Calendars|iCloud|On My Mac)$/.test(c.source ?? "")) continue;
      const email = /@/.test(c.source) ? c.source : /@/.test(c.title) ? c.title : null;
      if (email && !by.has(c.source)) by.set(c.source, email);
    }
    return [...new Set(by.values())];
  }

  // Google's page choosing which calendars sync to this Mac. Changes there take
  // a while to reach macOS; r (refresh) asks it to sync sooner.
  openSyncSettings(email) {
    this.openUrl(`https://calendar.google.com/calendar/syncselect?authuser=${encodeURIComponent(email)}`);
    this.message = `已開啟 ${email} 的同步設定，存檔後按 r 重新同步`;
  }

  calendarsBar(t) {
    const cals = this.data?.calendars ?? [];
    if (!cals.length) return null;
    const accts = this.accounts().map((email, i) => h_flex().id(`sync-${i}`).items_center().gap(4).px(7).py(2).rounded(10)
      .cursor_pointer().text_size(11).text_color(t.dim).border(1).border_color(t.border)
      .hover((s) => s.bg(t.selected).text_color(t.foreground))
      .on_click((_e, cx) => { this.openSyncSettings(email); cx.notify(); })
      .child("⚙ 同步設定").child(div().text_size(10.5).child(email.split("@")[0])));
    return h_flex().flex_wrap().gap(6).flex_none().children(cals.map((c, i) => {
      const off = this.hidden.has(c.id);
      return h_flex().id(`cal-${i}`).items_center().gap(5).px(7).py(2).rounded(10).cursor_pointer()
        .text_size(11.5).text_color(off ? t.dim : t.muted).bg(off ? t.popover : t.raised)
        .hover((s) => s.bg(t.selected))
        .on_click((_e, cx) => { this.toggleCal(c.id); cx.notify(); })
        .child(div().w(8).h(8).rounded(4).when(!off, (d) => d.bg(c.color)).border(1).border_color(c.color))
        .child(div().when(off, (d) => d.line_through()).child(c.title))
        .when(!!c.source && c.source !== c.title && !/^(Default|Other|Subscribed Calendars)$/.test(c.source),
          (el) => el.child(div().text_color(t.dim).text_size(10.5).child(c.source)));
    }).concat(accts.length ? [div().flex_1()] : [], accts));
  }

  chip(t, e, id, withTime) {
    const c = this.color(e);
    const on = this.sel === e.id && this.selStart === e.start;
    const off = e.declined || e.status === "canceled";
    return h_flex().id(id).gap(4).px(5).h(18).flex_none().items_center().rounded(4).cursor_pointer().overflow_hidden()
      .text_size(11).bg(e.allDay ? alpha(c, on ? 0.55 : 0.28) : on ? alpha(c, 0.3) : t.popover)
      .hover((s) => s.bg(alpha(c, 0.4)))
      .on_click((_e, cx) => { cx.stop_propagation(); this.select(e); cx.notify(); })
      .when(!e.allDay, (el) => el.child(div().w(6).h(6).rounded(3).flex_none().bg(c)))
      .when(withTime && !e.allDay, (el) => el.child(div().flex_none().text_color(t.dim).child(hm(e.start))))
      .child(div().truncate().text_color(off ? t.dim : t.foreground).when(off, (d) => d.line_through()).child(e.title));
  }

  // Day and week views: an all-day strip, then a scrolling 24-hour grid.
  timeGrid(t) {
    const [from, to] = this.range();
    const days = [];
    for (let d = from; d < to; d = addDays(d, 1)) days.push(d);
    const today = sod(this.now);
    const evs = this.events();
    const allDay = (d) => evs.filter((e) => (e.allDay || e.end - e.start >= DAY) && e.start < addDays(d, 1) && e.end > d);
    const timed = (d) => columns(evs.filter((e) => !e.allDay && e.end - e.start < DAY && e.start < addDays(d, 1) && e.end > d)
      .map((e) => ({ ev: e, s: Math.max(e.start, d), e: Math.min(e.end, addDays(d, 1)) })));
    const GUTTER = 48;
    const maxAll = Math.max(0, ...days.map((d) => allDay(d).length));

    const head = h_flex().flex_none().pl(GUTTER).border_b(1).border_color(t.border).children(days.map((d, i) => {
      const isToday = d === today;
      const dt = new Date(d);
      return h_flex().id(`dh-${i}`).flex_1().min_w(0).items_center().justify_center().gap(6).py(6).cursor_pointer()
        .hover((s) => s.bg(t.hover)).rounded(6)
        .on_click((_e, cx) => { this.anchor = d; this.setView("day", cx); cx.notify(); })
        .child(div().text_size(12).text_color(dt.getDay() === 0 || dt.getDay() === 6 ? t.dim : t.muted).child(`週${WEEKDAYS[dt.getDay()]}`))
        .child(div().px(6).py(1).rounded(10).text_size(14).font_semibold()
          .text_color(isToday ? t.accent_foreground : t.foreground).when(isToday, (x) => x.bg(t.accent))
          .child(String(dt.getDate())));
    }));

    const allRow = maxAll === 0 ? null : h_flex().flex_none().border_b(1).border_color(t.border).py(3)
      .child(div().w(GUTTER).flex_none().text_size(10.5).text_color(t.dim).pt(2).child("全天"))
      .children(days.map((d, i) => v_flex().flex_1().min_w(0).gap(2).px(2)
        .children(allDay(d).slice(0, 4).map((e, j) => this.chip(t, e, `ad-${i}-${j}`)))
        .when(allDay(d).length > 4, (el) => el.child(div().text_size(10.5).text_color(t.dim).px(4).child(`+${allDay(d).length - 4}`)))));

    // 24 hour rows (scroll_to_item targets), then the day columns laid over them.
    // The columns are absolute, so they must start at the same pt(8) as the rows.
    const hours = [];
    for (let h = 0; h < 24; h++) {
      hours.push(h_flex().h(HOUR).flex_none()
        .child(div().w(GUTTER).flex_none().pr(8).text_size(10.5).text_color(t.dim).mt(-7).text_right().child(h ? `${pad(h)}:00` : ""))
        .child(div().flex_1().h_full().border_t(1).border_color(alpha(t.border, 0.6))));
    }
    const cols = h_flex().absolute().top(8).bottom(0).left(GUTTER).right(0).children(days.map((d, i) => {
      const list = timed(d);
      const isToday = d === today;
      return div().relative().flex_1().min_w(0).h_full().border_l(1).border_color(alpha(t.border, 0.6))
        .when(isToday, (el) => el.bg(alpha(t.accent, 0.04)))
        .children(list.map((x, j) => {
          const e = x.ev;
          const c = this.color(e);
          const top = ((x.s - d) / 3600000) * HOUR;
          const height = Math.max(18, ((x.e - x.s) / 3600000) * HOUR - 2);
          const on = this.sel === e.id && this.selStart === e.start;
          const off = e.declined || e.status === "canceled";
          const w = 100 / x.cols;
          return v_flex().id(`ev-${i}-${j}`).absolute().top(top + 1).h(height)
            .left(`${w * x.col}%`).w(`${w}%`).px(1)
            .child(v_flex().size_full().overflow_hidden().rounded(5).px(6).py(2).cursor_pointer()
              .bg(alpha(c, on ? 0.5 : off ? 0.1 : 0.24)).border_l(3).border_color(c)
              .hover((s) => s.bg(alpha(c, 0.4)))
              .on_click((_e, cx) => { cx.stop_propagation(); this.select(e); cx.notify(); })
              .child(div().text_size(11.5).font_semibold().text_color(off ? t.dim : t.foreground)
                .when(off, (q) => q.line_through()).when(height < 34, (q) => q.truncate()).child(e.title))
              .when(height >= 34, (el) => el.child(div().text_size(10.5).text_color(t.muted).truncate()
                .child(`${hm(e.start)}–${hm(e.end)}${e.location && !e.meet ? ` · ${e.location}` : ""}`))));
        }))
        .when(isToday, (el) => el.child(h_flex().absolute().left(-4).right(0).top(((this.now - d) / 3600000) * HOUR - 4).h(8).items_center()
          .child(div().w(8).h(8).rounded(4).bg(t.ansi1)).child(div().flex_1().h(2).bg(t.ansi1))));
    }));

    if (!this.scrolled) {
      this.scrolled = true;
      // Start the view around 07:00 (or an hour before now on today).
      this.scrollTo = this.view !== "month" && days.includes(today) ? Math.max(0, new Date(this.now).getHours() - 1) : 7;
    }

    return v_flex().flex_1().min_h(0)
      .child(head)
      .when(!!allRow, (el) => el.child(allRow))
      .child(div().relative().flex_1().min_h(0)
        .child(v_flex().id("c-grid").size_full().overflow_y_scroll().track_scroll(this.scroll)
          .on_size_change((size, cx) => {
            if (this.scrollTo == null) return;
            // scroll_to_item reveals with the least movement: ask for the row
            // that should end up at the bottom of the viewport.
            const rows = Math.floor(size.height / HOUR);
            this.scroll.scroll_to_item(Math.min(23, this.scrollTo + rows - 1));
            this.scrollTo = null;
            cx.notify();
          })
          .child(v_flex().relative().flex_none().pt(8).children(hours).child(cols)))
        .child(Scrollbar.vertical("c-grid").absolute().inset_0()));
  }

  month(t) {
    const [from] = this.range();
    const today = sod(this.now);
    const month = new Date(this.anchor).getMonth();
    const evs = this.events();
    const rows = [];
    for (let w = 0; w < 6; w++) {
      const cells = [];
      for (let i = 0; i < 7; i++) {
        const d = addDays(from, w * 7 + i);
        const dt = new Date(d);
        const list = evs.filter((e) => e.start < addDays(d, 1) && e.end > d && !(e.allDay && e.end === d))
          .sort((a, b) => (b.allDay - a.allDay) || a.start - b.start);
        const isToday = d === today;
        const out = dt.getMonth() !== month;
        cells.push(v_flex().id(`m-${w}-${i}`).flex_1().min_w(0).h_full().overflow_hidden().gap(2).p(4)
          .border_l(i ? 1 : 0).border_color(t.border).cursor_pointer()
          .when(out, (el) => el.bg(alpha(t.canvas ?? t.background, 0.5)))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.anchor = d; this.setView("day", cx); cx.notify(); })
          .child(h_flex().child(div().px(5).rounded(9).text_size(12).font_semibold()
            .text_color(isToday ? t.accent_foreground : out ? t.dim : t.foreground).when(isToday, (x) => x.bg(t.accent))
            .child(dt.getDate() === 1 ? `${dt.getMonth() + 1}/1` : String(dt.getDate()))))
          .children(list.slice(0, 4).map((e, j) => this.chip(t, e, `mc-${w}-${i}-${j}`, true)))
          .when(list.length > 4, (el) => el.child(div().text_size(10.5).text_color(t.dim).px(4).child(`還有 ${list.length - 4} 個`))));
      }
      rows.push(h_flex().flex_1().min_h(0).border_t(1).border_color(t.border).children(cells));
    }
    const names = [];
    for (let i = 0; i < 7; i++) names.push(div().flex_1().text_center().text_size(12).text_color(t.muted).py(4).child(`週${WEEKDAYS[(this.ws + i) % 7]}`));
    return v_flex().flex_1().min_h(0).child(h_flex().flex_none().children(names)).children(rows);
  }

  details(t, e) {
    const c = this.color(e);
    const cal = this.data?.cal?.[e.calendar];
    const sameDay = sod(e.start) === sod(e.end - 1);
    const when = e.allDay
      ? (sameDay ? `${md(e.start)}（週${weekdayOf(e.start)}）全天` : `${md(e.start)} – ${md(e.end - 1)} 全天`)
      : sameDay ? `${md(e.start)}（週${weekdayOf(e.start)}）${hm(e.start)} – ${hm(e.end)}`
      : `${md(e.start)} ${hm(e.start)} – ${md(e.end)} ${hm(e.end)}`;
    const soon = !e.allDay && e.end > this.now ? (e.start > this.now ? until(e.start - this.now) : "進行中") : null;
    const statusMark = { accepted: "✓", declined: "✕", tentative: "?", pending: "…" };
    const line = (label, value, color) => value ? h_flex().gap(8).items_start()
      .child(div().w(40).flex_none().text_size(11).text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).text_size(12).text_color(color ?? t.foreground).child(value)) : null;
    const people = e.attendees ?? [];
    return v_flex().id("c-detail").w(330).flex_none().h_full().border_l(1).border_color(t.border).pl(14).gap(10)
      .overflow_y_scroll()
      .child(h_flex().items_start().gap(8)
        .child(div().mt(5).w(10).h(10).rounded(3).flex_none().bg(c))
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground)
          .when(e.declined || e.status === "canceled", (d) => d.line_through()).child(e.title))
        .child(div().id("c-detail-x").px(5).rounded(4).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_ev, cx) => { this.select(null); cx.notify(); }).child("✕")))
      .child(v_flex().gap(6).children([
        line("時間", when),
        line("", soon, t.accent),
        line("地點", e.location && e.location !== e.meet ? e.location : null),
        line("日曆", cal ? `${cal.title}${cal.source && !/^(Default|Other)$/.test(cal.source) ? ` · ${cal.source}` : ""}` : null),
        line("重複", e.recurring ? "重複活動" : null),
        line("狀態", e.declined ? "你已拒絕" : e.status === "canceled" ? "已取消" : e.status === "tentative" ? "未確定" : null, t.ansi3),
        line("主辦", e.organizer),
      ].filter(Boolean)))
      .child(h_flex().flex_wrap().gap(6)
        .when(!!e.meet, (el) => el.child(this.button(t, "c-join", "加入會議 ↵", () => this.openUrl(e.meet), true)))
        .when(!!e.meet, (el) => el.child(this.button(t, "c-copy-meet", "複製連結", (cx) => this.copy(e.meet, "會議連結", cx))))
        .when(!!e.url && e.url !== e.meet, (el) => el.child(this.button(t, "c-url", "開啟網址", () => this.openUrl(e.url))))
        .child(this.button(t, "c-ical", "在行事曆中打開", () => this.openInCalendar(e))))
      .when(people.length > 0, (el) => el.child(v_flex().gap(3)
        .child(div().text_size(11).text_color(t.dim).child(`參加者 ${people.length} 人 · ${people.filter((p) => p.status === "accepted").length} 人接受`))
        .children(people.slice(0, 30).map((p) => h_flex().gap(6).text_size(12)
          .child(div().w(12).flex_none().text_color(p.status === "accepted" ? t.ansi2 : p.status === "declined" ? t.ansi1 : t.dim)
            .child(statusMark[p.status] ?? "·"))
          .child(div().truncate().text_color(p.me ? t.accent : t.foreground).child(p.name || p.email || "?"))))
        .when(people.length > 30, (d) => d.child(div().text_size(11).text_color(t.dim).child(`還有 ${people.length - 30} 人`)))))
      .when(!!e.notes, (el) => el.child(v_flex().gap(3)
        .child(div().text_size(11).text_color(t.dim).child("備註"))
        .child(div().text_size(12).text_color(t.muted).child(e.notes.replace(/<[^>]+>/g, "").slice(0, 4000)))));
  }

  emptyState(t) {
    const d = this.data;
    let text = null;
    if (this.error) text = this.error;
    else if (!d) text = this.loading ? "讀取行事曆中…" : null;
    else if (d.access !== "full") text = d.access === "notDetermined"
      ? "等待行事曆權限：請在系統跳出的視窗按「允許」，然後按 r 重新讀取。"
      : "Herdr Calendar 沒有行事曆權限。到 系統設定 › 隱私權與安全性 › 行事曆 打開「Herdr Calendar」，然後按 r。";
    if (!text) return null;
    return div().px(10).py(8).rounded(6).bg(t.raised).text_size(12).text_color(this.error ? t.ansi1 : t.muted).child(text);
  }

  footer(t) {
    const next = this.nextMeeting();
    const noGoogle = this.data?.access === "full" && !(this.data.calendars ?? []).some((c) => /google|gmail/i.test(c.source) || /@/.test(c.source));
    let left;
    if (this.message) left = div().text_color(t.ansi2).child(this.message);
    else if (next) left = h_flex().gap(6).min_w(0)
      .child(div().flex_none().text_color(t.accent).child(next.start > this.now ? `下一個 ${until(next.start - this.now)}` : "進行中"))
      .child(div().truncate().text_color(t.foreground).child(`${hm(next.start)} ${next.title}`))
      .when(!!next.meet, (el) => el.child(div().flex_none().text_color(t.dim).child("· j 加入")));
    else if (noGoogle) left = div().text_color(t.dim).child("還沒看到 Google 日曆：到 系統設定 › 網際網路帳號 加入 Google 並打開「行事曆」。");
    else left = div();
    return h_flex().flex_none().items_center().gap(10).pt(6).border_t(1).border_color(t.border).text_size(11)
      .child(div().flex_1().min_w(0).child(left))
      .child(div().flex_none().text_color(t.dim).child("←→ 移動 · t 今天 · d/w/m 檢視 · r 重新整理 · ? 快捷鍵"));
  }

  render() {
    const t = theme();
    const sel = this.selected();
    if (this.sel && !sel) this.sel = null;
    const empty = this.emptyState(t);
    return v_flex()
      .id("calendar")
      .track_focus(this.handle)
      .size_full().p(16).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        const mod = e.modifiers.platform || e.modifiers.control;
        if (mod) return;
        if (isHelpKey(e)) { cx.stop_propagation(); return showKeys("calendar", "calendar"); }
        if (k === "escape") { if (this.sel) this.select(null); else return this.close(); }
        else if (k === "left" || k === "h") this.move(-1, cx);
        else if (k === "right" || k === "l") this.move(1, cx);
        else if (k === "t") this.today(cx);
        else if (k === "d") this.setView("day", cx);
        else if (k === "w") this.setView("week", cx);
        else if (k === "m") this.setView("month", cx);
        else if (k === "r") { this.message = null; this.load(cx, true, true); }
        else if (k === "s") { this.ws = this.ws ? 0 : 1; localStorage.setItem("weekStart", String(this.ws)); this.load(cx); }
        else if (k === "enter") { const m = sel?.meet; if (m) this.openUrl(m); else if (sel) this.openInCalendar(sel); }
        else if (k === "j") { const n = this.nextMeeting(); if (n?.meet) { this.openUrl(n.meet); this.close(); } else if (n) { this.select(n); } }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .on_click((_e, cx) => { if (this.sel) { this.select(null); cx.notify(); } })
      .child(this.header(t))
      .when(!!this.calendarsBar(t), (el) => el.child(this.calendarsBar(t)))
      .when(!!empty, (el) => el.child(empty))
      .child(h_flex().flex_1().min_h(0).gap(14)
        .child(v_flex().flex_1().min_w(0).h_full().child(this.view === "month" ? this.month(t) : this.timeGrid(t)))
        .when(!!sel, (el) => el.child(this.details(t, sel))))
      .child(this.footer(t));
  }
}
