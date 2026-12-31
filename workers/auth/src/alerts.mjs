/* Listing alert settings, saved from the site's Faded Listing Alerts and WAX Listing Alerts pages.
   The Discord bot (workers/bot) reads these and sends the alerts. Everything here needs a Discord sign-in. */
import { db, LIMITS } from "../../shared/schema.mjs";

const AA = ["https://wax.api.atomicassets.io", "https://wax-atomic-api.eosphere.io", "https://wax-atomic.alcor.exchange"];
const METHODS = ["dm", "webhook", "channel"];
const RULES = ["any", "max", "pct"];
const KINDS = ["faded", "wax"];
const FADED = "fadedmonsuta";
// a Discord webhook address (the only kind of web address the site will save)
export const WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?(?:discord|discordapp)\.com\/api(?:\/v\d{1,2})?\/webhooks\/(\d{5,25})\/([A-Za-z0-9_-]{20,100})$/;
const validName = a => typeof a === "string" && /^[a-z1-5.]{1,12}$/.test(a) && !a.endsWith(".");
const validId = n => Number.isInteger(n) && n > 0 && n < 1e12;

export function cleanRule(kind, type, value) {
  if (!RULES.includes(type)) return null;
  if (type === "any") return { type, value: null };
  const v = Number(value);
  if (type === "max") return v > 0 && v <= 1e9 ? { type, value: Math.round(v * 1e4) / 1e4 } : null;
  if (type === "pct") return kind === "faded" && v >= 1 && v <= 1000 ? { type, value: Math.round(v * 10) / 10 } : null;
  return null;
}
const mask = url => { const m = String(url).match(WEBHOOK_RE); return m ? "Webhook …" + m[2].slice(-4) : ""; };

async function aa(path, fetcher = fetch) {
  for (const host of AA) {
    try {
      const r = await fetcher(host + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) });
      if (r.status === 404 || r.status === 416) return null;
      if (r.ok) { const j = await r.json(); return j && j.success ? j.data : null; }
    } catch (e) { /* try the next server */ }
  }
  throw new Error("busy");
}

async function view(D, id) {
  const s = await D.prepare("SELECT method, webhook, paused, status, status_at, last_ok_at FROM alert_settings WHERE discord_id = ?").bind(id).first();
  const r = await D.prepare("SELECT id, kind, collection, schema_name, template_id, rule_type, rule_value, paused, created_at FROM alert_rules WHERE discord_id = ? ORDER BY kind, created_at, id").bind(id).all();
  const q = await D.prepare("SELECT COUNT(*) AS n FROM notify_queue WHERE discord_id = ? AND kind = 'test'").bind(id).first();
  return {
    ok: true,
    settings: {
      method: s ? s.method : "dm", webhook: s && s.webhook ? mask(s.webhook) : "", paused: !!(s && s.paused),
      status: s ? s.status : "", statusAt: s ? s.status_at : null, lastOkAt: s ? s.last_ok_at : null, testWaiting: !!(q && q.n)
    },
    rules: (r.results || []).map(x => ({ id: x.id, kind: x.kind, collection: x.collection, schema: x.schema_name, template: x.template_id || null,
      type: x.rule_type, value: x.rule_value, paused: !!x.paused, at: x.created_at })),
    limits: LIMITS
  };
}
async function ensureSettings(D, id, now) {
  await D.prepare("INSERT OR IGNORE INTO alert_settings (discord_id, updated_at) VALUES (?, ?)").bind(id, now).run();
}

export async function getAlerts(req, env, h) {
  const g = await h.signedIn(req, env); if (g.res) return g.res;
  return h.json(req, await view(await db(env), g.s.id));
}

/* Add things to watch. Faded: { kind: "faded", templates: [ids], type, value }.
   WAX: { kind: "wax", collection, schema?, templates?: [ids], type, value } (no templates = the whole collection or schema). */
export async function addAlerts(req, env, h, fetcher = fetch) {
  const g = await h.guard(req, env); if (g.res) return g.res;
  const b = await h.body(req);
  if (!b || !KINDS.includes(b.kind)) return h.json(req, { ok: false, error: "Which kind of alert?" }, 400);
  const rule = cleanRule(b.kind, b.type, b.value);
  if (!rule) return h.json(req, { ok: false, error: b.type === "pct" ? "Use a percentage from 1 to 1000." : "Choose a price rule (and a price above 0)." }, 400);
  let items;
  if (b.kind === "faded") {
    const ids = Array.isArray(b.templates) ? [...new Set(b.templates.map(Number))] : [];
    if (!ids.length || ids.length > LIMITS.faded || !ids.every(validId)) return h.json(req, { ok: false, error: "Pick at least one card." }, 400);
    items = ids.map(t => ({ c: FADED, s: "", t }));
  } else {
    const col = String(b.collection || "").trim().toLowerCase(), sch = String(b.schema || "").trim().toLowerCase();
    if (!validName(col)) return h.json(req, { ok: false, error: "That isn't a WAX collection name (up to 12 letters a-z, numbers 1-5 and dots)." }, 400);
    if (sch && !validName(sch)) return h.json(req, { ok: false, error: "That isn't a schema name." }, 400);
    const ids = Array.isArray(b.templates) ? [...new Set(b.templates.map(Number))] : [];
    if (ids.length > LIMITS.wax || !ids.every(validId)) return h.json(req, { ok: false, error: "Template numbers must be whole numbers." }, 400);
    try {
      if (!(await aa(`/atomicassets/v1/collections/${col}`, fetcher))) return h.json(req, { ok: false, error: `There's no collection called "${col}".` }, 400);
      if (sch && !(await aa(`/atomicassets/v1/schemas/${col}/${sch}`, fetcher))) return h.json(req, { ok: false, error: `"${col}" has no schema called "${sch}".` }, 400);
    } catch (e) { return h.json(req, { ok: false, error: "The WAX NFT servers didn't answer, so the collection couldn't be checked. Please try again." }, 503); }
    items = ids.length ? ids.map(t => ({ c: col, s: sch, t })) : [{ c: col, s: sch, t: 0 }];
  }
  const D = await db(env), now = Date.now();
  const existing = await D.prepare("SELECT collection AS c, schema_name AS s, template_id AS t FROM alert_rules WHERE discord_id = ? AND kind = ?").bind(g.s.id, b.kind).all();
  const have = new Set((existing.results || []).map(x => x.c + "|" + x.s + "|" + x.t));
  const fresh = items.filter(x => !have.has(x.c + "|" + x.s + "|" + x.t)).length;
  if (have.size + fresh > LIMITS[b.kind]) {
    const left = Math.max(0, LIMITS[b.kind] - have.size);
    return h.json(req, { ok: false, error: `You can have up to ${LIMITS[b.kind]} ${b.kind === "faded" ? "Faded" : "WAX"} alerts. You have ${have.size}, so you can add ${left} more.` }, 400);
  }
  await ensureSettings(D, g.s.id, now);
  // one statement for any number of items (json_each keeps it inside the database's per-query limits)
  await D.prepare(`INSERT INTO alert_rules (discord_id, kind, collection, schema_name, template_id, rule_type, rule_value, paused, created_at)
      SELECT ?, ?, json_extract(value, '$.c'), json_extract(value, '$.s'), json_extract(value, '$.t'), ?, ?, 0, ? FROM json_each(?)
      WHERE true
      ON CONFLICT (discord_id, kind, collection, schema_name, template_id) DO UPDATE SET rule_type = excluded.rule_type, rule_value = excluded.rule_value, paused = 0`)
    .bind(g.s.id, b.kind, rule.type, rule.value, now, JSON.stringify(items)).run();
  return h.json(req, { ...(await view(D, g.s.id)), added: fresh, updated: items.length - fresh });
}

const idList = ids => Array.isArray(ids) && ids.length && ids.length <= 200 && ids.every(x => validId(Number(x))) ? JSON.stringify(ids.map(Number)) : null;

// change the price rule of some alerts (percent rules only apply to Faded cards)
export async function changeAlerts(req, env, h) {
  const g = await h.guard(req, env); if (g.res) return g.res;
  const b = await h.body(req), ids = b && idList(b.ids);
  if (!ids) return h.json(req, { ok: false, error: "Pick the alerts to change." }, 400);
  const rule = cleanRule(b.type === "pct" ? "faded" : "wax", b.type, b.value);
  if (!rule) return h.json(req, { ok: false, error: "Choose a price rule (and a price above 0)." }, 400);
  const D = await db(env);
  await D.prepare(`UPDATE alert_rules SET rule_type = ?, rule_value = ? WHERE discord_id = ? AND id IN (SELECT value FROM json_each(?)) AND (? != 'pct' OR kind = 'faded')`)
    .bind(rule.type, rule.value, g.s.id, ids, rule.type).run();
  return h.json(req, await view(D, g.s.id));
}

export async function removeAlerts(req, env, h) {
  const g = await h.guard(req, env); if (g.res) return g.res;
  const b = await h.body(req), D = await db(env);
  if (b && b.all === true && KINDS.includes(b.kind)) await D.prepare("DELETE FROM alert_rules WHERE discord_id = ? AND kind = ?").bind(g.s.id, b.kind).run();
  else {
    const ids = b && idList(b.ids);
    if (!ids) return h.json(req, { ok: false, error: "Pick the alerts to remove." }, 400);
    await D.prepare("DELETE FROM alert_rules WHERE discord_id = ? AND id IN (SELECT value FROM json_each(?))").bind(g.s.id, ids).run();
  }
  return h.json(req, await view(D, g.s.id));
}

// pause or resume some alerts ({ ids, paused }) or all of them ({ paused })
export async function pauseAlerts(req, env, h) {
  const g = await h.guard(req, env); if (g.res) return g.res;
  const b = await h.body(req);
  if (!b || typeof b.paused !== "boolean") return h.json(req, { ok: false }, 400);
  const D = await db(env), now = Date.now();
  if (b.ids !== undefined) {
    const ids = idList(b.ids);
    if (!ids) return h.json(req, { ok: false, error: "Pick the alerts to pause or resume." }, 400);
    await D.prepare("UPDATE alert_rules SET paused = ? WHERE discord_id = ? AND id IN (SELECT value FROM json_each(?))").bind(b.paused ? 1 : 0, g.s.id, ids).run();
  } else {
    await ensureSettings(D, g.s.id, now);
    await D.prepare("UPDATE alert_settings SET paused = ?, updated_at = ? WHERE discord_id = ?").bind(b.paused ? 1 : 0, now, g.s.id).run();
  }
  return h.json(req, await view(D, g.s.id));
}

// how alerts are delivered: { method: "dm" | "webhook" | "channel", webhook?: "https://discord.com/api/webhooks/..." or "" to forget it }
export async function saveAlertSettings(req, env, h, fetcher = fetch) {
  const g = await h.guard(req, env); if (g.res) return g.res;
  const b = await h.body(req);
  if (!b || !METHODS.includes(b.method)) return h.json(req, { ok: false, error: "Choose how to get alerts." }, 400);
  const D = await db(env), now = Date.now();
  await ensureSettings(D, g.s.id, now);
  let hook = null;
  if (typeof b.webhook === "string" && b.webhook.trim()) {
    const url = b.webhook.trim().replace("discordapp.com", "discord.com");
    if (!WEBHOOK_RE.test(url)) return h.json(req, { ok: false, error: "That isn't a Discord webhook address. It should start with https://discord.com/api/webhooks/" }, 400);
    // make sure it exists (a webhook's own address can be read without signing in to anything)
    let r = null;
    try { r = await fetcher(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) }); } catch (e) {}
    if (!r || r.status === 404 || r.status === 401) return h.json(req, { ok: false, error: r ? "Discord says that webhook doesn't exist (it may have been deleted)." : "Discord didn't answer. Please try again." }, 400);
    if (!r.ok) return h.json(req, { ok: false, error: "Discord didn't accept that webhook. Please check it and try again." }, 400);
    hook = url;
  } else if (b.webhook === "") hook = "";
  if (b.method === "webhook") {
    const cur = await D.prepare("SELECT webhook FROM alert_settings WHERE discord_id = ?").bind(g.s.id).first();
    if (!(hook || (hook === null && cur && cur.webhook))) return h.json(req, { ok: false, error: "Paste your Discord webhook address first." }, 400);
  }
  if (hook !== null) await D.prepare("UPDATE alert_settings SET webhook = ? WHERE discord_id = ?").bind(hook, g.s.id).run();
  await D.prepare("UPDATE alert_settings SET method = ?, status = '', status_at = NULL, updated_at = ? WHERE discord_id = ?").bind(b.method, now, g.s.id).run();
  return h.json(req, await view(D, g.s.id));
}

// ask the bot to send a test message (it goes out within about a minute)
export async function testAlert(req, env, h) {
  const g = await h.guard(req, env); if (g.res) return g.res;
  const D = await db(env), now = Date.now();
  const last = await D.prepare("SELECT created_at FROM notify_queue WHERE discord_id = ? AND kind = 'test' ORDER BY id DESC LIMIT 1").bind(g.s.id).first();
  if (last) return h.json(req, { ok: false, error: "A test is already on its way. It should arrive within a minute or two." }, 429);
  await ensureSettings(D, g.s.id, now);
  await D.prepare("INSERT INTO notify_queue (discord_id, kind, payload, created_at) VALUES (?, 'test', '{}', ?)").bind(g.s.id, now).run();
  return h.json(req, await view(D, g.s.id));
}

// statements that remove everything alert-related for a person ("Remove everything about me")
export function deleteAlertData(D, id) {
  return [
    D.prepare("DELETE FROM alert_rules WHERE discord_id = ?").bind(id),
    D.prepare("DELETE FROM alert_settings WHERE discord_id = ?").bind(id),
    D.prepare("DELETE FROM notify_queue WHERE discord_id = ?").bind(id)
  ];
}
