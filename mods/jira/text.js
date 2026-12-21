// Pure text helpers: Jira's document format (ADF) to Markdown and back, dates,
// branch names and the first message for the AI. No Herdr imports, so node can test it.

const escapeMd = (s) => s.replace(/([\\`*_[\]<>])/g, "\\$1");

function inline(nodes, esc) {
  return (nodes ?? []).map((n) => {
    const a = n.attrs ?? {};
    switch (n.type) {
      case "text": {
        const marks = n.marks ?? [];
        const has = (type) => marks.find((m) => m.type === type);
        if (has("code")) return `\`${n.text}\``;
        let s = esc ? escapeMd(n.text) : n.text;
        // Markdown needs the markers against the word, not against a space.
        const wrap = (mark) => { s = s.replace(/^(\s*)([\s\S]*?)(\s*)$/, (_, x, y, z) => (y ? `${x}${mark}${y}${mark}${z}` : x + z)); };
        if (has("strong")) wrap("**");
        if (has("em")) wrap("*");
        if (has("strike")) wrap("~~");
        const href = has("link")?.attrs?.href;
        return href ? (href === n.text ? `<${href}>` : `[${s}](${href})`) : s;
      }
      case "hardBreak": return "  \n";
      case "mention": return `@${(a.text ?? "").replace(/^@/, "") || "某人"}`;
      case "emoji": return a.text ?? a.shortName ?? "";
      case "inlineCard": return a.url ? `<${a.url}>` : "";
      case "status": return `\`${a.text ?? ""}\``;
      case "date": return a.timestamp ? isoDate(Number(a.timestamp)) : "";
      case "mediaInline": return "［附件］";
      default: return inline(n.content, esc);
    }
  }).join("");
}

const indent = (text, pad) => text.split("\n").map((l, i) => (i && l ? pad + l : l)).join("\n");

function block(n, esc) {
  const kids = (sep = "\n\n") => (n.content ?? []).map((c) => block(c, esc)).filter((s) => s !== "").join(sep);
  const a = n.attrs ?? {};
  switch (n.type) {
    case "paragraph": return inline(n.content, esc);
    case "heading": return `${"#".repeat(a.level ?? 1)} ${inline(n.content, esc)}`;
    case "bulletList": return (n.content ?? []).map((i) => `- ${indent(block(i, esc), "  ")}`).join("\n");
    case "orderedList": return (n.content ?? []).map((i, x) => `${(a.order ?? 1) + x}. ${indent(block(i, esc), "   ")}`).join("\n");
    case "listItem": return kids("\n");
    case "taskList": case "decisionList": return kids("\n");
    case "taskItem": return `- ${a.state === "DONE" ? "☑" : "☐"} ${inline(n.content, esc)}`;
    case "decisionItem": return `- ${inline(n.content, esc)}`;
    case "blockquote": case "panel": return kids().split("\n").map((l) => `> ${l}`).join("\n");
    case "codeBlock": {
      const code = (n.content ?? []).map((c) => c.text ?? "").join("");
      const fence = "`".repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((m) => m.length + 1)));
      return `${fence}${a.language ?? ""}\n${code}\n${fence}`;
    }
    case "rule": return "---";
    case "expand": case "nestedExpand": return [a.title ? `**${esc ? escapeMd(a.title) : a.title}**` : "", kids()].filter(Boolean).join("\n\n");
    case "mediaSingle": case "mediaGroup": return kids("\n");
    case "media": return `［圖片${a.alt ? `：${a.alt}` : ""}］`;
    case "blockCard": case "embedCard": return a.url ? `<${a.url}>` : "";
    case "table": {
      const rows = (n.content ?? []).map((r) => (r.content ?? []).map((c) =>
        (c.content ?? []).map((x) => block(x, esc)).join(" ").replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|")));
      if (!rows.length) return "";
      const width = Math.max(...rows.map((r) => r.length));
      const line = (r) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
      return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
    }
    default: return n.content?.some((c) => c.type === "text") ? inline(n.content, esc) : n.content ? kids() : inline([n], esc);
  }
}

// escape: for a Markdown view. Off gives plain readable text (for the AI).
export function adfToMarkdown(doc, { escape = true } = {}) {
  if (!doc) return "";
  if (typeof doc === "string") return doc;
  return (doc.content ?? []).map((n) => block(n, escape)).filter((s) => s !== "").join("\n\n").trim();
}

const URL_RE = /https?:\/\/[^\s<>"'，。、）】]+/g;

export function textToAdf(text) {
  const line = (s) => {
    const out = [];
    let at = 0;
    for (const m of s.matchAll(URL_RE)) {
      if (m.index > at) out.push({ type: "text", text: s.slice(at, m.index) });
      out.push({ type: "text", text: m[0], marks: [{ type: "link", attrs: { href: m[0] } }] });
      at = m.index + m[0].length;
    }
    if (at < s.length) out.push({ type: "text", text: s.slice(at) });
    return out;
  };
  const content = text.replace(/\r/g, "").trim().split(/\n{2,}/).map((p) => ({
    type: "paragraph",
    content: p.split("\n").flatMap((s, i) => (i ? [{ type: "hardBreak" }, ...line(s)] : line(s))),
  }));
  return { type: "doc", version: 1, content };
}

// ---- dates (local calendar days as YYYY-MM-DD) -----------------------------------

export function isoDate(time) {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function addDays(now, days) {
  const d = new Date(now);
  return isoDate(new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime());
}

// "2026-12-25", "12/25", "+3", "今天", "明天". null: not a date.
export function parseDue(input, now = Date.now()) {
  const s = input.trim();
  if (/^(今天|today)$/i.test(s)) return addDays(now, 0);
  if (/^(明天|tomorrow)$/i.test(s)) return addDays(now, 1);
  let m = /^\+(\d{1,3})$/.exec(s);
  if (m) return addDays(now, Number(m[1]));
  const valid = (y, mo, d) => {
    const t = new Date(y, mo - 1, d);
    return t.getMonth() === mo - 1 && t.getDate() === d ? isoDate(t.getTime()) : null;
  };
  m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (!m) return null;
  const year = new Date(now).getFullYear();
  const day = valid(year, +m[1], +m[2]);
  // "1/5" typed in December is next January, "12/18" typed on the 21st is last week.
  return day && day < addDays(now, -60) ? valid(year + 1, +m[1], +m[2]) : day;
}

export function shortDate(iso, now = Date.now()) {
  if (!iso) return "";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return `${y === new Date(now).getFullYear() ? "" : `${y}/`}${m}/${d}`;
}

export function ago(iso, now = Date.now()) {
  const min = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  if (min < 1) return "剛剛";
  if (min < 60) return `${min} 分鐘前`;
  if (min < 1440) return `${Math.floor(min / 60)} 小時前`;
  if (min < 43200) return `${Math.floor(min / 1440)} 天前`;
  return shortDate(isoDate(new Date(iso).getTime()), now);
}

// ---- names and the task ------------------------------------------------------------

export function branchName(key, summary) {
  const words = summary.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return words.length >= 3 ? `${key}-${words}` : key;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n…（太長，後面省略，完整內容看連結）` : s);

export function aiTask(issue, url) {
  const f = issue.fields;
  const lines = [`請處理這張 Jira 單：${issue.key} ${f.summary}`, url];
  if (f.parent) lines.push(`上層工作：${f.parent.key} ${f.parent.fields?.summary ?? ""}`);
  if (f.duedate) lines.push(`到期日：${f.duedate}`);
  lines.push("", "以下是從 Jira 帶過來的內容：", "", "## 描述", clip(adfToMarkdown(f.description, { escape: false }), 6000) || "（沒有描述）");
  const comments = issue.comments ?? [];
  if (comments.length) {
    lines.push("", "## 留言（舊到新）");
    const text = comments.map((c) => `- ${c.author?.displayName ?? "?"}（${isoDate(new Date(c.created).getTime())}）：${indent(adfToMarkdown(c.body, { escape: false }), "  ")}`).join("\n");
    lines.push(clip(text, 6000));
  }
  return lines.join("\n");
}

// The transition into work: 進行中 / In Progress by name, else the first in that category.
export function startTransition(transitions) {
  const doing = transitions.filter((x) => x.to?.statusCategory?.key === "indeterminate");
  return doing.find((x) => /^(進行中|in progress|doing)$/i.test(x.to.name.trim())) ?? doing[0] ?? null;
}

// Fields a transition screen insists on that we can't fill in here.
export const requiredFields = (transition) =>
  Object.values(transition.fields ?? {}).filter((f) => f.required && !f.hasDefaultValue).map((f) => f.name);
