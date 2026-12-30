/* Test stand-ins for Cloudflare's storage (D1 database, KV) and for Discord and WAX. */
import { DatabaseSync } from "node:sqlite";

export function fakeD1() {
  const sql = new DatabaseSync(":memory:");
  const stmt = (q, args = []) => ({
    _q: q, _a: args,
    bind: (...a) => stmt(q, a),
    first: async () => { const r = sql.prepare(q).get(...args); return r === undefined ? null : { ...r }; },
    all: async () => ({ results: sql.prepare(q).all(...args).map(r => ({ ...r })) }),
    run: async () => { sql.prepare(q).run(...args); return { success: true }; }
  });
  return {
    _sql: sql,
    prepare: q => stmt(q),
    batch: async list => {
      sql.exec("BEGIN");
      try { const out = []; for (const s of list) { sql.prepare(s._q).run(...s._a); out.push({ success: true }); } sql.exec("COMMIT"); return out; }
      catch (e) { sql.exec("ROLLBACK"); throw e; }
    }
  };
}

export function fakeKV() {
  const m = new Map();
  return {
    _m: m,
    get: async (k, type) => { const v = m.has(k) ? m.get(k) : null; return v === null ? null : type === "json" ? JSON.parse(v) : v; },
    put: async (k, v) => { m.set(k, String(v)); },
    delete: async k => { m.delete(k); }
  };
}

/* fake internet: Discord sign-in and WAX get_account */
export function fakeNet(accounts) {
  const calls = [];
  const f = async (url, init = {}) => {
    url = String(url); calls.push(url);
    if (url === "https://discord.com/api/oauth2/token") return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
    if (url === "https://discord.com/api/users/@me") return new Response(JSON.stringify({ id: f.discordId, username: "marklar", global_name: "Marklar" }), { status: 200 });
    if (url.endsWith("/v1/chain/get_account")) {
      const name = JSON.parse(init.body).account_name;
      if (f.waxDown) return new Response("busy", { status: 503 });
      if (!accounts[name]) return new Response('{"error":{"what":"unknown key"}}', { status: 500 });
      return new Response(JSON.stringify(accounts[name]), { status: 200 });
    }
    throw new Error("unexpected fetch " + url);
  };
  f.calls = calls; f.discordId = "123456789012345678";
  return f;
}

export const SITE = "https://www.bongsleyinstitute.com";
export function req(path, { method = "GET", origin = SITE, cookie, body } = {}) {
  const h = new Headers();
  if (origin) h.set("origin", origin);
  if (cookie) h.set("cookie", cookie);
  if (body !== undefined) h.set("content-type", "application/json");
  return new Request("https://auth.bongsleyinstitute.com" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
}
