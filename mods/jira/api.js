// Jira Cloud REST v3 for one signed-in account. The Authorization header comes from
// auth.mjs (Keychain) and is kept in memory only.

import { exec, appHome } from "herdr";

export const HELPER = () => `${appHome()}/mods/jira/auth.mjs`;
export const CONFIG = () => `${appHome()}/jira.json`;
const LOOPBACK = "http://127.0.0.1:47823";

export async function helper(args, timeout = 30000) {
  let r;
  try {
    r = await exec("node", [HELPER(), ...args], { timeout });
  } catch (e) {
    throw new Error(`登入工具跑不起來（需要 node）：${e?.message ?? e}`);
  }
  let out = null;
  try { out = JSON.parse(r.stdout.trim().split("\n").pop()); } catch {}
  if (!out) throw new Error(r.stderr.trim().split("\n")[0] || "登入工具沒有回應");
  if (!out.ok) throw new Error(out.error);
  return out;
}

const sleep = (cx, ms) => new Promise((resolve) => cx.timer.after(ms, () => resolve(null)));

// Starts the helper, then hands it the secrets over loopback once it listens.
export async function signIn(method, secrets, nonce, cx) {
  const done = helper(["login", method, nonce, CONFIG()], 330000);
  let ended = false;
  done.then(() => { ended = true; }, () => { ended = true; });
  for (let i = 0; i < 40 && !ended; i++) {
    await sleep(cx, 150);
    try {
      const r = await fetch(`${LOOPBACK}/secret`, { method: "POST", headers: { "x-nonce": nonce, "Content-Type": "application/json" }, body: JSON.stringify(secrets) });
      if (r.ok) break;
    } catch {}
  }
  return (await done).account;
}

export const cancelSignIn = () => fetch(`${LOOPBACK}/cancel`, { method: "POST" }).catch(() => {});

const tokens = new Map(); // account id → { header, expires } or the promise of it

async function authorization(account) {
  const held = await tokens.get(account.id);
  if (held && (held.expires === null || held.expires - 60000 > Date.now())) return held.header;
  const asking = helper(["access", account.id]);
  tokens.set(account.id, asking);
  try {
    return (await asking).header;
  } catch (e) {
    tokens.delete(account.id);
    throw e;
  }
}

export const forget = (id) => tokens.delete(id);

function errorText(status, body) {
  const parts = [...(body?.errorMessages ?? []), ...Object.entries(body?.errors ?? {}).map(([k, v]) => `${k}: ${v}`)];
  if (parts.length) return parts.join("；");
  if (status === 401) return "登入失效了，按 U 重新登入";
  if (status === 403) return "這個帳號沒有權限";
  if (status === 404) return "找不到，或這個帳號看不到它";
  if (status === 429) return "Jira 說太頻繁了，等一下再試";
  return `Jira 回應 ${status}`;
}

export async function call(account, method, path, body) {
  for (let attempt = 0; ; attempt++) {
    const headers = { Authorization: await authorization(account), Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let r;
    try {
      r = await fetch(`${account.base}/rest/api/3${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      throw new Error(`連不到 Jira：${e?.message ?? e}`);
    }
    if (r.status === 401 && attempt === 0) { tokens.delete(account.id); continue; }
    const text = await r.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!r.ok) throw new Error(errorText(r.status, json));
    return json;
  }
}
