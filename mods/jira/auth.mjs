// Sign-in helper for the jira mod, run with node. The only code that touches the
// secrets: they live in the macOS Keychain (service "herdr-jira"), never in
// jira.json, argv or logs. The mod hands them over a loopback request.
//
//   auth.mjs login token|oauth <nonce> <jira.json>   wait for POST /secret, sign in
//   auth.mjs access <account id>                     { base, header, expires }
//   auth.mjs logout <account id> <jira.json>
//   auth.mjs has-client                              is an OAuth app saved?
//
// Prints one JSON object: { ok: true, ... } or { ok: false, error }.

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";

const PORT = 47823;
const REDIRECT = `http://localhost:${PORT}/callback`;
const SCOPES = "read:jira-work write:jira-work read:jira-user offline_access";
const SERVICE = "herdr-jira";
const CLIENT = "oauth-client";

class Fail extends Error {}

function print(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

// ---- Keychain ----------------------------------------------------------------
// `security -i` reads commands from stdin, so values stay out of argv. It has a
// line limit, so a value is base64 in pieces: "<id>#0" is "<count>.<piece>".

const safeId = (id) => {
  if (!/^[\w.:-]+$/.test(id)) throw new Fail("帳號代號不正確");
  return id;
};

function keychainGet(id) {
  safeId(id);
  const piece = (i) => {
    const r = spawnSync("security", ["find-generic-password", "-s", SERVICE, "-a", `${id}#${i}`, "-w"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const first = piece(0);
  if (first === null) return null;
  const dot = first.indexOf(".");
  let text = first.slice(dot + 1);
  for (let i = 1; i < Number(first.slice(0, dot)); i++) {
    const next = piece(i);
    if (next === null) return null;
    text += next;
  }
  try {
    return JSON.parse(Buffer.from(text, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function keychainSet(id, value) {
  safeId(id);
  const pieces = Buffer.from(JSON.stringify(value)).toString("base64").match(/.{1,1500}/g);
  const lines = pieces.map((p, i) =>
    `add-generic-password -U -s ${SERVICE} -a "${id}#${i}" -l "Herdr Jira" -w "${i === 0 ? `${pieces.length}.` : ""}${p}"`);
  spawnSync("security", ["-i"], { input: lines.join("\n") + "\n", encoding: "utf8" });
  if (JSON.stringify(keychainGet(id)) !== JSON.stringify(value)) throw new Fail("寫不進 macOS 鑰匙圈");
}

function keychainDelete(id) {
  safeId(id);
  for (let i = 0; i < 20; i++) {
    const r = spawnSync("security", ["delete-generic-password", "-s", SERVICE, "-a", `${id}#${i}`]);
    if (r.status !== 0) break;
  }
}

// ---- jira.json (accounts, no secrets) ------------------------------------------

function editConfig(file, change) {
  let json = {};
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw new Fail(`jira.json 讀不懂：${e.message}`);
  }
  change(json);
  writeFileSync(`${file}.tmp`, JSON.stringify(json, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

function saveAccount(file, account) {
  editConfig(file, (json) => {
    json.accounts = [...(json.accounts ?? []).filter((a) => a.id !== account.id), account];
    json.active = account.id;
    json.site = account.site;
  });
}

// ---- Atlassian -----------------------------------------------------------------

async function request(url, options = {}) {
  let r;
  try {
    r = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new Fail(`連不到 ${new URL(url).host}（${e.cause?.code ?? e.message}）`);
  }
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: r.status, ok: r.ok, body };
}

const postJson = (url, body) =>
  request(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });

// "team", "team.atlassian.net" or any URL on it. Only Atlassian Cloud hosts, so a
// typo can't send the token somewhere else.
function siteHost(input) {
  let host = String(input ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "");
  if (host && !host.includes(".")) host += ".atlassian.net";
  if (!/^[a-z0-9-]+\.atlassian\.net$/.test(host)) throw new Fail("網址要像 your-team.atlassian.net");
  return host;
}

async function loginToken({ site, email, token }) {
  const host = siteHost(site);
  email = String(email ?? "").trim();
  token = String(token ?? "").trim();
  if (!email || !token) throw new Fail("Email 和 API token 都要填");
  const header = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
  const tenant = await request(`https://${host}/_edge/tenant_info`);
  const cloudId = tenant.body?.cloudId;
  if (!cloudId) throw new Fail(`找不到 ${host} 這個站台`);
  // Classic tokens work on the site; tokens with scopes only through the gateway.
  let status = 0;
  for (const base of [`https://${host}`, `https://api.atlassian.com/ex/jira/${cloudId}`]) {
    const me = await request(`${base}/rest/api/3/myself`, { headers: { Authorization: header, Accept: "application/json" } });
    if (me.ok && me.body?.accountId) {
      const id = safeId(`token:${me.body.accountId}:${cloudId}`);
      keychainSet(id, { header });
      return { id, kind: "token", site: host, base, email, name: me.body.displayName, accountId: me.body.accountId };
    }
    status = me.status;
  }
  throw new Fail(status === 401 || status === 403 ? "Email 或 API token 不對，或沒有這個站台的權限" : `Jira 回應 ${status}`);
}

async function finishOauth(client, code, site) {
  const token = await postJson("https://auth.atlassian.com/oauth/token", {
    grant_type: "authorization_code", client_id: client.id, client_secret: client.secret, code, redirect_uri: REDIRECT,
  });
  if (!token.ok || !token.body?.access_token) {
    throw new Fail(`授權失敗：${token.body?.error_description ?? token.body?.error ?? token.status}`);
  }
  const { access_token, refresh_token } = token.body;
  if (!refresh_token) throw new Fail("沒有拿到 refresh token，請再授權一次");
  const header = `Bearer ${access_token}`;
  const list = await request("https://api.atlassian.com/oauth/token/accessible-resources", { headers: { Authorization: header, Accept: "application/json" } });
  const sites = (Array.isArray(list.body) ? list.body : []).filter((s) => s.scopes?.includes("read:jira-work"));
  if (!sites.length) throw new Fail("這個帳號沒有可用的 Jira 站台");
  const picked = sites.find((s) => new URL(s.url).host === site) ?? sites[0];
  const base = `https://api.atlassian.com/ex/jira/${picked.id}`;
  const me = await request(`${base}/rest/api/3/myself`, { headers: { Authorization: header, Accept: "application/json" } });
  if (!me.ok) throw new Fail(`讀不到帳號資料（${me.status}），請確認 app 有加 read:jira-user 權限`);
  const id = safeId(`oauth:${me.body.accountId}:${picked.id}`);
  keychainSet(id, { refresh: refresh_token, client });
  return { id, kind: "oauth", site: new URL(picked.url).host, base, email: me.body.emailAddress ?? "", name: me.body.displayName, accountId: me.body.accountId };
}

// ---- the loopback server ---------------------------------------------------------

const PAGE = (title, text) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:16px system-ui;display:grid;place-items:center;height:90vh;color-scheme:light dark">
<div style="text-align:center"><h2>${title}</h2><p>${text}</p></div>`;

function login(method, nonce, file) {
  return new Promise((resolve, reject) => {
    const state = randomBytes(24).toString("hex");
    let started = false;
    let client = null;
    let site = null;
    const servers = [];
    const end = (fn, value) => {
      for (const s of servers) { s.close(); s.closeAllConnections?.(); }
      fn(value);
    };
    const later = (fn, value) => setTimeout(() => end(fn, value), 150); // let the reply go out

    const handle = async (req, res) => {
      const url = new URL(req.url, `http://localhost:${PORT}`);
      const reply = (status, body, type = "text/plain") => {
        res.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" });
        res.end(body);
      };
      if (req.method === "POST" && url.pathname === "/cancel") {
        reply(200, "ok");
        return later(reject, new Fail("登入已取消"));
      }
      if (req.method === "POST" && url.pathname === "/secret" && !started && req.headers["x-nonce"] === nonce) {
        started = true;
        let text = "";
        for await (const chunk of req) text += chunk;
        reply(200, "ok");
        try {
          const body = JSON.parse(text);
          if (method === "token") {
            const account = await loginToken(body);
            saveAccount(file, account);
            return later(resolve, account);
          }
          site = body.site ? siteHost(body.site) : null;
          if (body.clientId && body.clientSecret) {
            client = { id: String(body.clientId).trim(), secret: String(body.clientSecret).trim() };
            keychainSet(CLIENT, client);
          } else {
            client = keychainGet(CLIENT);
          }
          if (!client) throw new Fail("還沒有 OAuth app 的 Client ID 和 Secret");
          const query = new URLSearchParams({
            audience: "api.atlassian.com", client_id: client.id, scope: SCOPES,
            redirect_uri: REDIRECT, state, response_type: "code", prompt: "consent",
          });
          spawn("open", [`https://auth.atlassian.com/authorize?${query}`], { stdio: "ignore" });
        } catch (e) {
          later(reject, e);
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/callback" && client && url.searchParams.get("state") === state) {
        const code = url.searchParams.get("code");
        try {
          if (!code) throw new Fail(url.searchParams.get("error") === "access_denied" ? "你在網頁上取消了授權" : "授權沒有完成");
          const account = await finishOauth(client, code, site);
          saveAccount(file, account);
          reply(200, PAGE("登入完成", "可以關掉這個分頁，回到 Herdr。"), "text/html");
          later(resolve, account);
        } catch (e) {
          reply(200, PAGE("登入沒有完成", "請回到 Herdr 看原因。"), "text/html");
          later(reject, e);
        }
        return;
      }
      reply(404, "not found");
    };

    const listen = (host, required) => {
      const server = createServer((req, res) => void handle(req, res).catch((e) => later(reject, e)));
      server.on("error", (e) => {
        if (required) end(reject, new Fail(e.code === "EADDRINUSE" ? `port ${PORT} 被其他程式占用` : e.message));
      });
      server.listen(PORT, host);
      servers.push(server);
    };
    // Someone else's unfinished sign-in would hold the port: end it first.
    fetch(`http://127.0.0.1:${PORT}/cancel`, { method: "POST", signal: AbortSignal.timeout(1000) })
      .then(() => new Promise((r) => setTimeout(r, 400)), () => {})
      .then(() => { listen("127.0.0.1", true); listen("::1", false); });
    setTimeout(() => end(reject, new Fail("等太久了，請再試一次")), 5 * 60 * 1000).unref();
  });
}

// ---- access ------------------------------------------------------------------------

async function access(id) {
  const secret = keychainGet(id);
  if (!secret) throw new Fail("鑰匙圈裡找不到這個帳號，請重新登入");
  if (secret.header) return { header: secret.header, expires: null };
  const r = await postJson("https://auth.atlassian.com/oauth/token", {
    grant_type: "refresh_token", client_id: secret.client.id, client_secret: secret.client.secret, refresh_token: secret.refresh,
  });
  if (!r.ok || !r.body?.access_token) {
    if (r.status >= 500) throw new Fail(`Atlassian 登入服務暫時有問題（${r.status}）`);
    throw new Fail("網頁授權已過期，請重新登入");
  }
  // Refresh tokens rotate: the old one stops working, so keep the new one.
  if (r.body.refresh_token) keychainSet(id, { ...secret, refresh: r.body.refresh_token });
  return { header: `Bearer ${r.body.access_token}`, expires: Date.now() + (r.body.expires_in ?? 3600) * 1000 };
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "login") print({ ok: true, account: await login(args[0], args[1], args[2]) });
  else if (command === "access") print({ ok: true, ...(await access(args[0])) });
  else if (command === "has-client") print({ ok: true, client: !!keychainGet(CLIENT) });
  else if (command === "logout") {
    keychainDelete(args[0]);
    editConfig(args[1], (json) => {
      json.accounts = (json.accounts ?? []).filter((a) => a.id !== args[0]);
      if (json.active === args[0]) json.active = json.accounts[0]?.id ?? null;
    });
    print({ ok: true });
  } else throw new Fail(`unknown command: ${command}`);
} catch (e) {
  print({ ok: false, error: e instanceof Fail ? e.message : `登入工具出錯：${e.message}` });
}
process.exit(0);
