/* Listing alerts: every minute, read new AtomicMarket listings in the collections people watch, match them
   against everyone's alerts, and send each person one message with their matches.

   Cloudflare's free plan allows 10 ms of computing and 50 outside calls per run, so: one call for the
   listings (only the watched collections), one for the card list (only if someone uses "% of fair price"),
   and the rest for Discord. Messages that don't fit wait in notify_queue for the next run. */
import { db } from "../../shared/schema.mjs";
import { discord, call, OutOfCalls, RateLimited, SITE } from "./discord.mjs";
import { loadCards, fmtW, imgUrl } from "./cards.mjs";

const AA = ["https://wax.api.atomicassets.io", "https://wax-atomic-api.eosphere.io", "https://wax-atomic.alcor.exchange"];
export const CHANNEL_NAME = "bongsley-bot-notifications";
const PAGE = 50;                 // listings per run (keeps computing time and database lookups small; more wait for the next minute)
const MAX_EMBEDS = 10;           // Discord allows 10 per message
const NOTE_EVERY = 24 * 3600e3;  // how often to repeat "I couldn't DM you" in the channel

async function getState(D, keys) {
  const r = await D.prepare(`SELECT k, v FROM bot_state WHERE k IN (${keys.map(() => "?").join(",")})`).bind(...keys).all();
  const o = {}; for (const x of r.results || []) o[x.k] = x.v; return o;
}
const setState = (D, k, v) => D.prepare("INSERT INTO bot_state (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(k, String(v));

/* ---------- matching ---------- */
const name = a => String((a && (a.name || (a.data && a.data.name) || (a.template && a.template.immutable_data && a.template.immutable_data.name))) || "NFT #" + (a && a.asset_id)).slice(0, 120);
const image = a => String((a && ((a.data && a.data.img) || (a.template && a.template.immutable_data && a.template.immutable_data.img))) || "");

/* One listing -> { sale, col, schema, template, per, copies, name, img } or null (not WAX, or several different NFTs). */
export function readListing(s) {
  if (!s || !s.price || s.price.token_symbol !== "WAX" || !Array.isArray(s.assets) || !s.assets.length) return null;
  const a = s.assets[0], col = a.collection && a.collection.collection_name, schema = a.schema && a.schema.schema_name;
  const tpl = a.template ? Number(a.template.template_id) : 0;
  if (!col || !s.assets.every(x => x.collection && x.collection.collection_name === col && (x.template ? Number(x.template.template_id) : 0) === tpl && (x.schema && x.schema.schema_name) === schema)) return null;
  if (!tpl && s.assets.length > 1) return null;   // several different template-less NFTs: no per-NFT price
  const total = Number(s.price.amount) / 10 ** Number(s.price.token_precision);
  if (!(total > 0)) return null;
  return { sale: String(s.sale_id), col, schema, template: tpl, per: total / s.assets.length, copies: s.assets.length, name: name(a), img: image(a), seller: s.seller, at: Number(s.created_at_time) || 0 };
}

/* The highest price a rule accepts per NFT, or null for "any price". pct rules need the card's fair price. */
export function ruleLimit(rule, cards) {
  if (rule.rule_type === "max") return rule.rule_value;
  if (rule.rule_type === "pct") { const c = cards && cards.byId.get(Number(rule.template_id)); return c && c.typ > 0 ? c.typ * rule.rule_value / 100 : -1; }
  return null;
}
export function matches(listings, rules, cards) {
  const byCol = new Map();
  for (const r of rules) { if (!byCol.has(r.collection)) byCol.set(r.collection, []); byCol.get(r.collection).push(r); }
  const out = new Map();     // discord_id -> [{ listing, rule }]
  for (const l of listings) {
    const seen = new Set();
    for (const r of byCol.get(l.col) || []) {
      if (r.template_id && r.template_id !== l.template) continue;
      if (r.schema_name && r.schema_name !== l.schema) continue;
      if (r.kind === "faded" && !r.template_id) continue;
      const lim = ruleLimit(r, cards);
      if (lim !== null && !(l.per <= lim + 1e-9)) continue;
      if (seen.has(r.discord_id)) continue;     // one mention per person per listing
      seen.add(r.discord_id);
      if (!out.has(r.discord_id)) out.set(r.discord_id, []);
      out.get(r.discord_id).push({ l, r });
    }
  }
  return out;
}

/* ---------- messages ---------- */
const ruleText = (r, cards) => r.rule_type === "any" ? "any price" : r.rule_type === "max" ? "at or below " + fmtW(r.rule_value)
  : "at or below " + r.rule_value + "% of fair price" + (ruleLimit(r, cards) > 0 ? " (" + fmtW(ruleLimit(r, cards)) + ")" : "");
/* All of a person's matches from one run, as messages of up to 10 listings each (Discord's limit per message). */
export function alertMessages(list, cards) {
  const out = [];
  for (let i = 0; i < list.length; i += MAX_EMBEDS) out.push(alertMessage(list.slice(i, i + MAX_EMBEDS), cards, list.length, i / MAX_EMBEDS + 1, Math.ceil(list.length / MAX_EMBEDS)));
  return out;
}
export function alertMessage(list, cards, total = list.length, part = 1, parts = 1) {
  const embeds = list.slice(0, MAX_EMBEDS).map(({ l, r }) => {
    const c = l.col === "fadedmonsuta" && cards ? cards.byId.get(l.template) : null;
    const lines = [`**${fmtW(l.per)}**${l.copies > 1 ? " each · " + l.copies + " copies" : ""} · listed by ${l.seller}`];
    if (c && c.typ != null) lines.push(`Fair price ${fmtW(c.typ)} (${{ g: "Good", f: "Fair", r: "Rough", s: "Similar cards" }[c.conf] || "Rough"} confidence)`);
    lines.push(`${l.col}${l.schema ? " · " + l.schema : ""}${l.template ? " · template " + l.template : ""} · your alert: ${ruleText(r, cards)}`);
    const e = { title: l.name, url: "https://wax.atomichub.io/market/sale/wax-mainnet/" + l.sale, description: lines.join("\n"), color: 0x7cf29a };
    const img = imgUrl(l.img); if (img) e.thumbnail = { url: img };
    return e;
  });
  return { content: `🔔 **${total} new listing${total === 1 ? "" : "s"} matching your alerts**` + (parts > 1 ? ` (message ${part} of ${parts})` : ""), embeds };
}
const TEST = { content: "✅ **Test from the Bongsley bot.** Your listing alerts will arrive like this. Change how you get them on the alert pages:\n" + SITE + "/tools/faded-alerts/ · " + SITE + "/tools/wax-alerts/" };
const FAIL_NOTE = id => `\n-# <@${id}> I couldn't DM you, so this is here instead. To get DMs, open this server's menu → Privacy Settings → turn on Direct Messages. Or paste a webhook, or choose "ping me here", at ${SITE}/tools/faded-alerts/`;

/* ---------- delivery ---------- */
async function homeChannel(env, D, b, st) {
  if (st.home_channel) return st.home_channel;
  if (!env.HOME_GUILD_ID) return null;
  const r = await discord(env, b, `/guilds/${env.HOME_GUILD_ID}/channels`);
  const ch = r.ok && Array.isArray(r.data) ? r.data.find(c => c.type === 0 && c.name === CHANNEL_NAME) : null;
  if (ch) { st.home_channel = ch.id; await setState(D, "home_channel", ch.id).run(); }
  return ch ? ch.id : null;
}
async function toChannel(env, D, b, st, id, msg, note) {
  const ch = await homeChannel(env, D, b, st);
  if (!ch) return { ok: false, status: `I couldn't find the #${CHANNEL_NAME} channel.` };
  const r = await discord(env, b, `/channels/${ch}/messages`, { method: "POST",
    body: { content: `<@${id}> ` + msg.content + (note ? FAIL_NOTE(id) : ""), embeds: msg.embeds, allowed_mentions: { users: [id] } } });
  return r.ok ? { ok: true } : { ok: false, status: `Posting in #${CHANNEL_NAME} failed (Discord said ${r.status}).` };
}
async function toDm(env, D, b, s, id, msg) {
  let ch = s.dm_channel;
  if (!ch) {
    const r = await discord(env, b, "/users/@me/channels", { method: "POST", body: { recipient_id: id } });
    if (!r.ok || !r.data || !r.data.id) return { ok: false, blocked: true };
    ch = r.data.id; s.dm_channel = ch; s.changed = true;
  }
  const r = await discord(env, b, `/channels/${ch}/messages`, { method: "POST", body: { content: msg.content, embeds: msg.embeds, allowed_mentions: { parse: [] } } });
  if (r.ok) return { ok: true };
  if (r.status === 404) { s.dm_channel = ""; s.changed = true; }
  return { ok: false, blocked: r.status === 403 || r.code === 50007 };
}
async function toWebhook(b, s, msg) {
  const r = await call(b, s.webhook + "?wait=false", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "Bongsley alerts", content: msg.content, embeds: msg.embeds, allowed_mentions: { parse: [] } }) });
  if (r.status === 429) throw new RateLimited(5);
  return { ok: r.ok || r.status === 204, gone: r.status === 404 || r.status === 401 };
}

/* Send one message to one person the way they chose, falling back to a DM (if their webhook is gone)
   and then to a ping in the channel (if DMs are closed). Updates s (their settings) with what happened. */
export async function deliver(env, D, b, st, s, msg, now) {
  const id = s.discord_id;
  let method = s.method || "dm";
  if (method === "webhook" && s.webhook) {
    const r = await toWebhook(b, s, msg);
    if (r.ok) return done(s, now, "");
    s.status = r.gone ? "Your webhook doesn't exist any more (it may have been deleted), so I sent a DM instead." : "Your webhook didn't accept the message, so I sent a DM instead.";
    s.status_at = now; s.changed = true;
    if (r.gone) { s.webhook = ""; s.method = "dm"; }
    method = "dm";
  }
  if (method === "channel") {
    const r = await toChannel(env, D, b, st, id, msg, false);
    return r.ok ? done(s, now, "") : fail(s, now, r.status);
  }
  const r = await toDm(env, D, b, s, id, msg);
  if (r.ok) return done(s, now, s.status && s.status_at === now ? s.status : "");
  // DMs are closed (or they share no server with the bot): ping them in the channel, with how to fix it once a day
  const note = !s.note_at || now - s.note_at > NOTE_EVERY;
  const c = await toChannel(env, D, b, st, id, msg, note);
  if (note && c.ok) { s.note_at = now; s.changed = true; }
  return c.ok ? done(s, now, "I couldn't DM you (your DMs may be closed for this server), so alerts were posted in #" + CHANNEL_NAME + " instead.")
    : fail(s, now, "I couldn't DM you, and " + (c.status || "the channel post failed") + " Check that you're in The Bongsley Institute's Discord with DMs on, or use a webhook.");
}
function done(s, now, status) { s.last_ok_at = now; s.status = status; s.status_at = status ? now : null; s.changed = true; return true; }
function fail(s, now, status) { s.status = status; s.status_at = now; s.changed = true; return false; }

const saveSettings = (D, s, now) => D.prepare(`INSERT INTO alert_settings (discord_id, method, webhook, dm_channel, status, status_at, last_ok_at, note_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (discord_id) DO UPDATE SET method = excluded.method, webhook = excluded.webhook, dm_channel = excluded.dm_channel,
    status = excluded.status, status_at = excluded.status_at, last_ok_at = excluded.last_ok_at, note_at = excluded.note_at`)
  .bind(s.discord_id, s.method || "dm", s.webhook || "", s.dm_channel || "", s.status || "", s.status_at || null, s.last_ok_at || null, s.note_at || null, now);

/* ---------- one run ---------- */
async function listingsSince(b, cols, since, limit) {
  const q = `/atomicmarket/v1/sales?state=1&collection_whitelist=${cols.map(encodeURIComponent).join(",")}&after=${since}&sort=created&order=asc&limit=${limit}`;
  for (const host of AA) {
    if (b.left <= 8) break;           // keep calls for Discord
    try {
      const r = await call(b, host + q, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
      if (r.ok) { const j = await r.json(); if (j && j.success && Array.isArray(j.data)) return j.data; }
    } catch (e) { if (e instanceof OutOfCalls) throw e; }
  }
  return null;
}

export async function runAlerts(env, b, now = Date.now()) {
  const D = await db(env), report = { listings: 0, matched: 0, sent: 0, queued: 0, failed: 0 };
  const st = await getState(D, ["alerts_since", "alerts_running", "home_channel"]);
  const crashed = st.alerts_running && now - Number(st.alerts_running) < 10 * 60000;    // the last run didn't finish
  await setState(D, "alerts_running", now).run();

  // 1. messages waiting from earlier runs (tests from the site, alerts that didn't fit)
  const queued = (await D.prepare("SELECT q.id, q.discord_id, q.kind, q.payload, q.tries, q.created_at FROM notify_queue q ORDER BY q.id LIMIT 15").all()).results || [];
  const settings = new Map();
  const loadSettings = async ids => {
    const need = [...new Set(ids)].filter(id => !settings.has(id));
    for (let i = 0; i < need.length; i += 90) {
      const part = need.slice(i, i + 90);
      const r = await D.prepare(`SELECT * FROM alert_settings WHERE discord_id IN (${part.map(() => "?").join(",")})`).bind(...part).all();
      for (const s of r.results || []) settings.set(s.discord_id, { ...s });
      for (const id of part) if (!settings.has(id)) settings.set(id, { discord_id: id, method: "dm", webhook: "", dm_channel: "", paused: 0 });
    }
  };
  await loadSettings(queued.map(q => q.discord_id));
  const doneQ = [], retryQ = [], later = [];
  let stop = false;
  for (const q of queued) {
    if (stop) break;
    const s = settings.get(q.discord_id);
    let msg = TEST;
    if (q.kind === "alert") { try { msg = JSON.parse(q.payload); } catch (e) { doneQ.push(q.id); continue; } }
    try {
      const ok = await deliver(env, D, b, st, s, msg, now);
      if (ok) { report.sent++; doneQ.push(q.id); } else if (q.tries >= 4 || now - q.created_at > 86400e3) { report.failed++; doneQ.push(q.id); } else retryQ.push(q.id);
    } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) stop = true; else throw e; }
  }

  // 2. new listings
  const rules = (await D.prepare(`SELECT r.id, r.discord_id, r.kind, r.collection, r.schema_name, r.template_id, r.rule_type, r.rule_value
      FROM alert_rules r LEFT JOIN alert_settings s ON s.discord_id = r.discord_id WHERE r.paused = 0 AND COALESCE(s.paused, 0) = 0`).all()).results || [];
  let since = Number(st.alerts_since) || now - 2 * 60000;
  if (now - since > 30 * 60000) since = now - 10 * 60000;           // the bot was off: don't flood people with old listings
  const writes = [];
  if (rules.length && !stop) {
    const cols = [...new Set(rules.map(r => r.collection))].slice(0, 100);
    const raw = await listingsSince(b, cols, since, crashed ? 15 : PAGE).catch(e => { if (e instanceof OutOfCalls) return null; throw e; });
    if (raw) {
      report.listings = raw.length;
      let newest = since;
      for (const s of raw) { const t = Number(s.created_at_time) || 0; if (t > newest) newest = t; }
      // leave out listings already handled (the time window overlaps by a moment)
      const ids = raw.map(s => String(s.sale_id));
      const seenRows = ids.length ? (await D.prepare(`SELECT sale_id FROM alert_seen WHERE sale_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all()).results || [] : [];
      const seen = new Set(seenRows.map(r => r.sale_id));
      const fresh = raw.filter(s => !seen.has(String(s.sale_id))).map(readListing).filter(Boolean);
      const needCards = rules.some(r => r.rule_type === "pct") || fresh.some(l => l.col === "fadedmonsuta");
      const cards = needCards ? await loadCards(b, now) : null;
      const found = matches(fresh, rules, cards);
      // nobody is alerted about their own listing (a wallet they linked on the site)
      if (found.size) {
        const who = [...found.keys()].slice(0, 90);
        const own = (await D.prepare(`SELECT account, discord_id FROM wallets WHERE discord_id IN (${who.map(() => "?").join(",")})`).bind(...who).all()).results || [];
        const mine = new Set(own.map(w => w.discord_id + "|" + w.account));
        for (const [id, list] of [...found]) { const keep = list.filter(m => !mine.has(id + "|" + m.l.seller)); if (keep.length) found.set(id, keep); else found.delete(id); }
      }
      const newIds = ids.filter(x => !seen.has(x));
      if (newIds.length) writes.push(D.prepare(`INSERT OR IGNORE INTO alert_seen (sale_id, at) SELECT value, ? FROM json_each(?)`).bind(now, JSON.stringify(newIds)));
      await loadSettings([...found.keys()]);
      for (const [id, list] of found) {
        report.matched += list.length;
        const s = settings.get(id);
        for (const msg of alertMessages(list, cards)) {
          if (stop) { later.push([id, msg]); continue; }
          try { if (await deliver(env, D, b, st, s, msg, now)) report.sent++; else { report.failed++; later.push([id, msg]); } }
          catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) { stop = true; later.push([id, msg]); } else throw e; }
        }
      }
      // next run starts from the newest listing seen. With none, move up to 5 minutes ago (listings can show up
      // on the servers a little late; ones already handled are skipped).
      writes.push(setState(D, "alerts_since", raw.length ? newest : Math.max(since, now - 5 * 60000)));
    }
  } else if (!rules.length) writes.push(setState(D, "alerts_since", now));

  // 3. save what happened
  if (doneQ.length) writes.push(D.prepare("DELETE FROM notify_queue WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(doneQ)));
  if (retryQ.length) writes.push(D.prepare("UPDATE notify_queue SET tries = tries + 1 WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(retryQ)));
  if (later.length) {
    report.queued = later.length;
    writes.push(D.prepare("INSERT INTO notify_queue (discord_id, kind, payload, created_at) SELECT json_extract(value, '$[0]'), 'alert', json_extract(value, '$[1]'), ? FROM json_each(?)")
      .bind(now, JSON.stringify(later.map(([id, m]) => [id, JSON.stringify(m)]))));
  }
  for (const s of settings.values()) if (s.changed) writes.push(saveSettings(D, s, now));
  writes.push(D.prepare("DELETE FROM alert_seen WHERE at < ?").bind(now - 6 * 3600e3));
  writes.push(D.prepare("DELETE FROM bot_state WHERE k = 'alerts_running'"));
  await D.batch(writes);
  return report;
}
