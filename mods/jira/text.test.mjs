// node --test mods/jira
import { test } from "node:test";
import assert from "node:assert/strict";
import { adfToMarkdown, textToAdf, parseDue, branchName, startTransition, requiredFields, aiTask, shortDate } from "./text.js";

const p = (...content) => ({ type: "paragraph", content });
const tx = (text, ...marks) => ({ type: "text", text, marks: marks.map((type) => ({ type })) });
const doc = (...content) => ({ type: "doc", version: 1, content });
const now = new Date(2026, 11, 21, 15).getTime();

test("adf to markdown", () => {
  assert.equal(adfToMarkdown(null), "");
  assert.equal(adfToMarkdown(doc(p(tx("a "), tx("粗 ", "strong"), tx("x*y")))), "a **粗** x\\*y");
  assert.equal(adfToMarkdown(doc(p(tx("x*y"))), { escape: false }), "x*y");
  const li = (...c) => ({ type: "listItem", content: c });
  assert.equal(adfToMarkdown(doc({ type: "bulletList", content: [li(p(tx("a")), { type: "bulletList", content: [li(p(tx("b")))] }), li(p(tx("c")))] })), "- a\n  - b\n- c");
  assert.equal(adfToMarkdown(doc({ type: "codeBlock", attrs: { language: "js" }, content: [{ type: "text", text: "a*b" }] })), "```js\na*b\n```");
  const cell = (s) => ({ type: "tableCell", content: [p(tx(s))] });
  assert.equal(adfToMarkdown(doc({ type: "table", content: [{ type: "tableRow", content: [cell("h"), cell("i")] }, { type: "tableRow", content: [cell("1"), cell("a|b")] }] })), "| h | i |\n| --- | --- |\n| 1 | a\\|b |");
  assert.equal(adfToMarkdown(doc({ type: "mediaSingle", content: [{ type: "media", attrs: {} }] })), "［圖片］");
});

test("text to adf", () => {
  const d = textToAdf("看 https://a.b/c 吧\n第二行\n\n新段");
  assert.equal(d.content.length, 2);
  assert.deepEqual(d.content[0].content.map((n) => n.type), ["text", "text", "text", "hardBreak", "text"]);
  assert.equal(d.content[0].content[1].marks[0].attrs.href, "https://a.b/c");
});

test("due dates", () => {
  assert.equal(parseDue("12/25", now), "2026-12-25");
  assert.equal(parseDue("12/18", now), "2026-12-18");
  assert.equal(parseDue("1/5", now), "2027-01-05");
  assert.equal(parseDue("+11", now), "2027-01-01");
  assert.equal(parseDue("明天", now), "2026-12-22");
  assert.equal(parseDue("2027/2/29", now), null);
  assert.equal(parseDue("abc", now), null);
  assert.equal(shortDate("2027-01-05", now), "2027/1/5");
});

test("branch names", () => {
  assert.equal(branchName("TIC-1", "改善自訂情境生成速度"), "TIC-1");
  assert.equal(branchName("TIC-1", "Fix login API 錯誤"), "TIC-1-fix-login-api");
});

test("transitions", () => {
  const to = (name, key) => ({ name, to: { name, statusCategory: { key } } });
  assert.equal(startTransition([to("待辦", "new"), to("審核中", "indeterminate"), to("進行中", "indeterminate")]).name, "進行中");
  assert.equal(startTransition([to("完成", "done")]), null);
  assert.deepEqual(requiredFields({ fields: { a: { required: true, name: "原因" }, b: { required: true, hasDefaultValue: true, name: "x" } } }), ["原因"]);
});

test("ai task", () => {
  const s = aiTask({ key: "T-1", fields: { summary: "S", description: doc(p(tx("D*"))) }, comments: [{ author: { displayName: "A" }, created: "2026-12-20T10:00:00.000+0800", body: doc(p(tx("hi"))) }] }, "https://x/browse/T-1");
  assert.match(s, /T-1 S\nhttps:\/\/x/);
  assert.match(s, /D\*/);
  assert.match(s, /A（2026-12-20）：hi/);
});
