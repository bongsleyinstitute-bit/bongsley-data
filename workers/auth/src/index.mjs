/* Bongsley Institute account service: https://auth.bongsleyinstitute.com
   - Optional "Sign in with Discord" (remembers the safety lessons on any device)
   - Linking WAX wallets to a Discord account, proven with a wallet's "this is me" signature
   - The public trading list (only people who chose to be on it)

   Stores (Cloudflare KV "SESSIONS"): sign-in sessions, short-lived sign-in states, safety-lesson records.
   Stores (Cloudflare D1 "DB"): Discord ID and name, linked wallets, whether the person is on the trading list,
   listing alert settings (see alerts.mjs; the Discord bot in workers/bot sends the alerts).
   Never stores Discord access tokens, emails, passwords, private keys or anything else about a wallet.

   Built and deployed by .github/workflows/deploy-workers.yml (tests run first). Secrets live in Cloudflare:
   DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET. */
import { verifyProof, ProofError } from "./verify.mjs";
import { db } from "../../shared/schema.mjs";
import { getBank, importBank, saveQuestion, setActive, deleteQuestions, isQuizAdmin, getWeeks, saveWeek } from "./quiz.mjs";
import { getAlerts, addAlerts, changeAlerts, removeAlerts, pauseAlerts, saveAlertSettings, testAlert, deleteAlertData } from "./alerts.mjs";

const SITES = ["https://bongsleyinstitute.com", "https://www.bongsleyinstitute.com"];
const REDIRECT = "https://auth.bongsleyinstitute.com/callback";
const COOKIE = "bsid";
const SESSION_DAYS = 90;
const EVERY = ["1m", "3m", "never"];
const MAX_WALLETS = 20;              // per Discord account
const CHALLENGE_MINUTES = 10;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname, m = req.method;
    try {
      if (m === "OPTIONS") return preflight(req);
      if (p === "/login" && m === "GET") return login(url, env);
      if (p === "/callback" && m === "GET") return callback(url, env);
      if (p === "/me" && m === "GET") return me(req, env);
      if (p === "/safety" && m === "POST") return saveSafety(req, env);
      if (p === "/logout" && m === "POST") return logout(req, env);
      if (p === "/wallet/challenge" && m === "POST") return challenge(req, env);
      if (p === "/wallet/link" && m === "POST") return linkWallet(req, env);
      if (p === "/wallet/unlink" && m === "POST") return unlinkWallet(req, env);
      if (p === "/wallet/visibility" && m === "POST") return setVisibility(req, env);
      if (p === "/listing" && m === "POST") return setListing(req, env);
      if (p === "/account/delete" && m === "POST") return deleteAccount(req, env);
      if (p === "/traders" && m === "GET") return traders(req, env);
      if (p === "/alerts" && m === "GET") return getAlerts(req, env, H);
      if (p === "/alerts/add" && m === "POST") return addAlerts(req, env, H);
      if (p === "/alerts/change" && m === "POST") return changeAlerts(req, env, H);
      if (p === "/alerts/remove" && m === "POST") return removeAlerts(req, env, H);
      if (p === "/alerts/pause" && m === "POST") return pauseAlerts(req, env, H);
      if (p === "/alerts/settings" && m === "POST") return saveAlertSettings(req, env, H);
      if (p === "/alerts/test" && m === "POST") return testAlert(req, env, H);
      if (p === "/quiz/bank" && m === "GET") return getBank(req, env, H);
      if (p === "/quiz/import" && m === "POST") return importBank(req, env, H);
      if (p === "/quiz/save" && m === "POST") return saveQuestion(req, env, H);
      if (p === "/quiz/active" && m === "POST") return setActive(req, env, H);
      if (p === "/quiz/delete" && m === "POST") return deleteQuestions(req, env, H);
      if (p === "/quiz/weeks" && m === "GET") return getWeeks(req, env, H);
      if (p === "/quiz/week" && m === "POST") return saveWeek(req, env, H);
      return text("Not found", 404);
    } catch (e) {
      console.log("error", p, e && e.stack || e);
      return text("Something went wrong.", 500);
    }
  }
};

/* ---------- database: tables are listed in ../shared/schema.mjs (shared with the Discord bot) ---------- */

/* ---------- helpers ---------- */
const randomId = (bytes = 32) => [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
// a one-time code that is also a valid WAX name (12 characters a-z, 1-5) so wallets can sign it
const randomName = () => [...crypto.getRandomValues(new Uint8Array(12))].map(b => "abcdefghijklmnopqrstuvwxyz12345"[b % 31]).join("");
const baseHeaders = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store", "x-frame-options": "DENY" };
function text(body, status = 200, extra = {}) { return new Response(body, { status, headers: { ...baseHeaders, "content-type": "text/plain; charset=utf-8", ...extra } }); }
function allowedOrigin(req) { const o = req.headers.get("origin"); return SITES.includes(o) ? o : null; }
function cors(req) {
  const o = allowedOrigin(req);
  return o ? { "access-control-allow-origin": o, "access-control-allow-credentials": "true", "vary": "Origin" } : {};
}
function json(req, data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...baseHeaders, ...cors(req), "content-type": "application/json", ...extra } });
}
function preflight(req) {
  if (!allowedOrigin(req)) return text("Forbidden", 403);
  return new Response(null, { status: 204, headers: { ...baseHeaders, ...cors(req), "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" } });
}
function getCookie(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([a-f0-9]{64})(?:;|$)"));
  return m ? m[1] : null;
}
async function session(req, env) {
  const sid = getCookie(req, COOKIE);
  if (!sid) return null;
  const s = await env.SESSIONS.get("session:" + sid, "json");
  return s && s.id ? { sid, ...s } : null;
}
function safeReturn(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" && SITES.includes(u.origin)) { u.hash = ""; return u.toString(); }
  } catch (e) {}
  return SITES[0] + "/account/";
}
async function body(req) { try { const b = await req.json(); return b && typeof b === "object" ? b : {}; } catch (e) { return null; } }
// every POST must come from the site and from a signed-in person
async function guard(req, env) {
  if (!allowedOrigin(req)) return { res: text("Forbidden", 403) };
  const s = await session(req, env);
  if (!s) return { res: json(req, { ok: false, error: "Please sign in with Discord first." }, 401) };
  return { s };
}
// for reading something private with GET: from the site, signed in
async function signedIn(req, env) {
  if (!allowedOrigin(req)) return { res: text("Forbidden", 403) };
  const s = await session(req, env);
  if (!s) return { res: json(req, { ok: false, error: "Please sign in with Discord first." }, 401) };
  return { s };
}
const H = { guard, signedIn, json, body };   // passed to the alert settings code (alerts.mjs)
const validAccount = a => typeof a === "string" && /^[a-z1-5.]{1,12}$/.test(a) && !a.endsWith(".");

async function userState(env, id) {
  const D = await db(env);
  const u = await D.prepare("SELECT username, listed FROM users WHERE discord_id = ?").bind(id).first();
  const w = await D.prepare("SELECT account, source, verified_at, public FROM wallets WHERE discord_id = ? ORDER BY created_at").bind(id).all();
  return {
    listed: !!(u && u.listed),
    wallets: (w.results || []).map(r => ({ account: r.account, verified: r.source === "verified", source: r.source, verifiedAt: r.verified_at || null, public: r.public !== 0 }))
  };
}

/* ---------- Discord sign-in ---------- */
async function login(url, env) {
  const state = randomId(16);
  await env.SESSIONS.put("state:" + state, safeReturn(url.searchParams.get("return")), { expirationTtl: 600 });
  const q = new URLSearchParams({ response_type: "code", client_id: env.DISCORD_CLIENT_ID, scope: "identify", state, redirect_uri: REDIRECT });
  return Response.redirect("https://discord.com/oauth2/authorize?" + q.toString(), 302);
}

async function callback(url, env) {
  const state = url.searchParams.get("state") || "", code = url.searchParams.get("code") || "";
  if (!/^[a-f0-9]{32}$/.test(state)) return text("Sign-in link expired. Go back and try again.", 400);
  const back = await env.SESSIONS.get("state:" + state);
  if (!back) return text("Sign-in link expired. Go back and try again.", 400);
  await env.SESSIONS.delete("state:" + state);
  if (!code) return Response.redirect(back, 302); // the person cancelled on Discord

  const tok = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code", code, redirect_uri: REDIRECT })
  });
  if (!tok.ok) return text("Discord sign-in failed. Go back and try again.", 502);
  const { access_token } = await tok.json();
  const meRes = await fetch("https://discord.com/api/users/@me", { headers: { authorization: "Bearer " + access_token } });
  if (!meRes.ok) return text("Discord sign-in failed. Go back and try again.", 502);
  const u = await meRes.json();
  if (!/^\d{5,25}$/.test(String(u.id))) return text("Discord sign-in failed.", 502);

  const sid = randomId(32);
  const user = { id: String(u.id), username: String(u.global_name || u.username || "").slice(0, 40) };
  await env.SESSIONS.put("session:" + sid, JSON.stringify(user), { expirationTtl: SESSION_DAYS * 86400 });
  try {
    const D = await db(env), now = Date.now();
    await D.prepare(`INSERT INTO users (discord_id, username, listed, created_at, updated_at) VALUES (?, ?, 0, ?, ?)
      ON CONFLICT (discord_id) DO UPDATE SET username = excluded.username, updated_at = excluded.updated_at`).bind(user.id, user.username, now, now).run();
  } catch (e) { console.log("users upsert failed", e && e.message); }
  // "#signedin" tells the page to show the "you're connected" message and offer wallet linking
  return new Response(null, {
    status: 302,
    headers: { ...baseHeaders, location: back + "#signedin", "set-cookie": `${COOKIE}=${sid}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax` }
  });
}

async function me(req, env) {
  if (!allowedOrigin(req)) return text("Forbidden", 403);
  const s = await session(req, env);
  if (!s) return json(req, { user: null }, 401);
  const safety = await env.SESSIONS.get("user:" + s.id, "json");
  let st = { listed: false, wallets: [] };
  try { st = await userState(env, s.id); } catch (e) { console.log("me: db", e && e.message); }
  let quizAdmin = false; try { quizAdmin = await isQuizAdmin(env, s.id); } catch (e) {}
  return json(req, { user: { id: s.id, username: s.username }, safety: safety || null, quizAdmin, ...st });
}

async function saveSafety(req, env) {
  const g = await guard(req, env); if (g.res) return g.res;
  const b = await body(req);
  const v = Number(b && b.v), passedAt = Number(b && b.passedAt);
  if (!(v >= 1 && v < 1000) || !(passedAt > 1.7e12 && passedAt < Date.now() + 86400000) || !EVERY.includes(b.every)) return json(req, { ok: false }, 400);
  await env.SESSIONS.put("user:" + g.s.id, JSON.stringify({ v, passedAt, every: b.every }));
  return json(req, { ok: true });
}

async function logout(req, env) {
  if (!allowedOrigin(req)) return text("Forbidden", 403);
  const sid = getCookie(req, COOKIE);
  if (sid) await env.SESSIONS.delete("session:" + sid);
  return json(req, { ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
}

/* ---------- wallets ---------- */
async function challenge(req, env) {
  const g = await guard(req, env); if (g.res) return g.res;
  const D = await db(env), now = Date.now(), nonce = randomName();
  await D.batch([
    D.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now),
    D.prepare("INSERT INTO challenges (nonce, discord_id, expires_at) VALUES (?, ?, ?)").bind(nonce, g.s.id, now + CHALLENGE_MINUTES * 60000)
  ]);
  return json(req, { ok: true, nonce });
}

async function linkWallet(req, env) {
  const g = await guard(req, env); if (g.res) return g.res;
  const b = await body(req);
  if (!b || typeof b.proof !== "string" || b.proof.length > 2000 || typeof b.nonce !== "string" || !/^[a-z1-5]{12}$/.test(b.nonce)) {
    return json(req, { ok: false, error: "Something was missing from the wallet's answer. Please try again." }, 400);
  }
  const D = await db(env), now = Date.now();
  // the one-time code must exist, belong to this person and still be fresh; it can only be used once
  const ch = await D.prepare("SELECT discord_id, expires_at FROM challenges WHERE nonce = ?").bind(b.nonce).first();
  await D.prepare("DELETE FROM challenges WHERE nonce = ?").bind(b.nonce).run();
  if (!ch || ch.discord_id !== g.s.id || ch.expires_at < now) return json(req, { ok: false, error: "That linking attempt timed out. Please try again." }, 400);

  let r;
  try { r = await verifyProof(b.proof, b.nonce, { now }); }
  catch (e) {
    if (e instanceof ProofError) { console.log("proof rejected", e.message, e.detail); return json(req, { ok: false, error: e.message, detail: e.detail }, 400); }
    throw e;
  }
  const sig = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b.proof)))].map(x => x.toString(16).padStart(2, "0")).join("");
  const used = await D.prepare("SELECT 1 AS x FROM used_proofs WHERE signature = ?").bind(sig).first();
  if (used) return json(req, { ok: false, error: "That proof was already used. Please try again." }, 400);

  const count = await D.prepare("SELECT COUNT(*) AS n FROM wallets WHERE discord_id = ? AND account != ?").bind(g.s.id, r.account).first();
  if (count && count.n >= MAX_WALLETS) return json(req, { ok: false, error: `You can link up to ${MAX_WALLETS} wallets.` }, 400);

  const listed = typeof b.listed === "boolean" ? (b.listed ? 1 : 0) : null;
  const pub = b.public === false ? 0 : 1;
  const steps = [
    D.prepare("DELETE FROM wallet_blocks WHERE account = ? AND discord_id = ?").bind(r.account, g.s.id),
    D.prepare("INSERT INTO used_proofs (signature, used_at) VALUES (?, ?)").bind(sig, now),
    D.prepare("DELETE FROM used_proofs WHERE used_at < ?").bind(now - 7 * 86400000),
    D.prepare(`INSERT INTO users (discord_id, username, listed, created_at, updated_at) VALUES (?, ?, 0, ?, ?)
      ON CONFLICT (discord_id) DO UPDATE SET username = excluded.username, updated_at = excluded.updated_at`).bind(g.s.id, g.s.username || "", now, now),
    // a proven wallet moves to whoever proved it, replacing any earlier unproven link
    D.prepare(`INSERT INTO wallets (account, discord_id, source, verified_at, created_at, public) VALUES (?, ?, 'verified', ?, ?, ?)
      ON CONFLICT (account) DO UPDATE SET discord_id = excluded.discord_id, source = 'verified', verified_at = excluded.verified_at,
        public = CASE WHEN wallets.discord_id = excluded.discord_id THEN wallets.public ELSE excluded.public END`).bind(r.account, g.s.id, now, now, pub)
  ];
  if (listed !== null) steps.push(D.prepare("UPDATE users SET listed = ?, updated_at = ? WHERE discord_id = ?").bind(listed, now, g.s.id));
  await D.batch(steps);
  return json(req, { ok: true, account: r.account, ...(await userState(env, g.s.id)) });
}

async function unlinkWallet(req, env) {
  const g = await guard(req, env); if (g.res) return g.res;
  const b = await body(req);
  if (!b || !validAccount(b.account)) return json(req, { ok: false, error: "Which wallet?" }, 400);
  const D = await db(env), now = Date.now();
  await D.batch([
    D.prepare("DELETE FROM wallets WHERE account = ? AND discord_id = ?").bind(b.account, g.s.id),
    D.prepare("INSERT OR IGNORE INTO wallet_blocks (account, discord_id, created_at) VALUES (?, ?, ?)").bind(b.account, g.s.id, now)
  ]);
  return json(req, { ok: true, ...(await userState(env, g.s.id)) });
}

// show or hide one linked wallet on the trading list (it stays linked either way)
async function setVisibility(req, env) {
  const g = await guard(req, env); if (g.res) return g.res;
  const b = await body(req);
  if (!b || !validAccount(b.account) || typeof b.public !== "boolean") return json(req, { ok: false, error: "Which wallet?" }, 400);
  const D = await db(env);
  await D.prepare("UPDATE wallets SET public = ? WHERE account = ? AND discord_id = ?").bind(b.public ? 1 : 0, b.account, g.s.id).run();
  return json(req, { ok: true, ...(await userState(env, g.s.id)) });
}

async function setListing(req, env) {
  const g = await guard(req, env); if (g.res) return g.res;
  const b = await body(req);
  if (!b || typeof b.listed !== "boolean") return json(req, { ok: false }, 400);
  const D = await db(env), now = Date.now();
  await D.prepare(`INSERT INTO users (discord_id, username, listed, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (discord_id) DO UPDATE SET listed = excluded.listed, username = excluded.username, updated_at = excluded.updated_at`)
    .bind(g.s.id, g.s.username || "", b.listed ? 1 : 0, now, now).run();
  return json(req, { ok: true, ...(await userState(env, g.s.id)) });
}

// "Remove everything about me": wallets, list entry, alerts, safety record, and this sign-in
async function deleteAccount(req, env) {
  const g = await guard(req, env); if (g.res) return g.res;
  const D = await db(env);
  await D.batch([
    D.prepare("DELETE FROM wallets WHERE discord_id = ?").bind(g.s.id),
    D.prepare("DELETE FROM users WHERE discord_id = ?").bind(g.s.id),
    D.prepare("DELETE FROM challenges WHERE discord_id = ?").bind(g.s.id),
    D.prepare("DELETE FROM wallet_blocks WHERE discord_id = ?").bind(g.s.id),
    ...deleteAlertData(D, g.s.id)
  ]);
  await env.SESSIONS.delete("user:" + g.s.id);
  await env.SESSIONS.delete("session:" + g.s.sid);
  return json(req, { ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
}

/* ---------- public trading list ---------- */
async function traders(req, env) {
  if (!allowedOrigin(req)) return text("Forbidden", 403);
  const D = await db(env);
  const rows = await D.prepare(`SELECT u.discord_id AS id, u.username AS name, w.account AS account, w.source AS source, w.verified_at AS at
    FROM users u JOIN wallets w ON w.discord_id = u.discord_id WHERE u.listed = 1 AND w.public = 1 ORDER BY u.username COLLATE NOCASE, w.account`).all();
  const by = new Map();
  for (const r of rows.results || []) {
    if (!by.has(r.id)) by.set(r.id, { name: r.name, wallets: [] });
    by.get(r.id).wallets.push({ account: r.account, verified: r.source === "verified", source: r.source });
  }
  // Discord IDs are not shown; names and wallets only
  return json(req, { ok: true, updated: Date.now(), traders: [...by.values()] }, 200, { "cache-control": "public, max-age=60" });
}
