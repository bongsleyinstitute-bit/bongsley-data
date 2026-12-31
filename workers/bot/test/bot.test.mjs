/* Tests for the Discord bot: signatures, commands, and listing alerts with fake Discord and WAX servers. */
import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "../../shared/fake-d1.mjs";
import { db } from "../../shared/schema.mjs";
import worker, { tick } from "../src/index.mjs";
import { readListing, matches, alertMessages, CHANNEL_NAME } from "../src/alerts.mjs";
import { CARDS_URL, _resetCards } from "../src/cards.mjs";

const NOW = Date.UTC(2026, 11, 31, 12, 0, 0);
const ME = "111111111111111111", YOU = "222222222222222222";

/* ---------- a key pair standing in for Discord's ---------- */
const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const pubHex = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");
async function signed(body, { ts = Math.floor(Date.now() / 1000), bad = false } = {}) {
  const text = JSON.stringify(body);
  let sig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(ts + text))).toString("hex");
  if (bad) sig = sig.replace(/^./, c => c === "a" ? "b" : "a");
  return new Request("https://bot.bongsleyinstitute.com/interactions", { method: "POST", headers: { "x-signature-ed25519": sig, "x-signature-timestamp": String(ts), "content-type": "application/json" }, body: text });
}
function env(extra = {}) { return { DB: fakeD1(), DISCORD_PUBLIC_KEY: pubHex, DISCORD_APP_ID: "999", DISCORD_BOT_TOKEN: "tok", HOME_GUILD_ID: "777", ...extra }; }
async function ask(e, body) { const r = await worker.fetch(await signed(body), e, { waitUntil() {} }); return { status: r.status, j: await r.json().catch(() => null) }; }
const cmd = (name, options = [], user = ME) => ({ type: 2, data: { name, options }, member: { user: { id: user, username: "x" } } });

/* ---------- fake internet ---------- */
const CARDS = { v: 1, asOf: NOW, usdNow: 0.02, cards: {
  "100": ["I Gotta Rock", "Collab Promos", "Rock", 4, 4.2, 5, "g", 400, 80, 900, "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG", NOW - 3600e3, 0],
  "200": ["Marble Slab", "Collab Promos", "Marble", 14, 16.5, 20, "f", 5, 3, 12, "", NOW - 86400e3, 0],
  "300": ["Rare Thing", "Gilded Gen One", "Gilded", 900, 1000, 1200, "r", 0, 0, 1, "", NOW - 200 * 86400e3, 0]
} };
let listings = [], calls = [], dmBlocked = new Set(), hooks = new Map(), rateLimitAfter = Infinity;
function sale(id, template, per, { copies = 1, col = "fadedmonsuta", schema = "collabpromos", created = NOW - 30000, seller = "seller1" } = {}) {
  return { sale_id: String(id), seller, created_at_time: String(created), listing_symbol: "WAX",
    price: { token_symbol: "WAX", token_precision: 8, amount: String(Math.round(per * copies * 1e8)) },
    assets: Array.from({ length: copies }, (_, k) => ({ asset_id: String(id * 10 + k), name: "Card " + template, collection: { collection_name: col }, schema: { schema_name: schema }, template: template ? { template_id: String(template), immutable_data: { name: "Card " + template, img: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG" } } : null })) };
}
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
let sent = [];
globalThis.fetch = async (url, init = {}) => {
  url = String(url); calls.push((init.method || "GET") + " " + url);
  if (url === CARDS_URL) return json(CARDS);
  if (url.includes("/atomicmarket/v1/sales?state=1&collection_whitelist=")) {
    const after = Number(new URL(url).searchParams.get("after")), limit = Number(new URL(url).searchParams.get("limit"));
    const cols = new URL(url).searchParams.get("collection_whitelist").split(",");
    return json({ success: true, data: listings.filter(s => Number(s.created_at_time) > after && cols.includes(s.assets[0].collection.collection_name)).sort((a, b) => a.created_at_time - b.created_at_time).slice(0, limit) });
  }
  if (url.includes("/atomicmarket/v1/sales?collection_name=fadedmonsuta&template_id=")) return json({ success: true, data: [sale(55, 100, 4.1)] });
  if (url.startsWith("https://discord.com/api/v10/")) {
    if (calls.filter(c => c.includes("discord.com")).length > rateLimitAfter) return json({ retry_after: 2, global: false }, 429);
    const path = url.slice("https://discord.com/api/v10".length), body = init.body ? JSON.parse(init.body) : null;
    if (path === "/applications/999/commands" && init.method === "PUT") return json(body);
    if (path === "/users/@me/channels") return dmBlocked.has(body.recipient_id) ? json({ code: 50007, message: "Cannot send messages to this user" }, 403) : json({ id: "dm-" + body.recipient_id });
    if (path === "/guilds/777/channels") return json([{ id: "c1", type: 0, name: "general" }, { id: "c2", type: 0, name: CHANNEL_NAME }]);
    const m = path.match(/^\/channels\/([^/]+)\/messages$/);
    if (m) { sent.push({ to: m[1], ...body }); return json({ id: "m" + sent.length }); }
    return json({ message: "unknown" }, 404);
  }
  if (url.startsWith("https://discord.com/api/webhooks/")) {
    const base = url.split("?")[0];
    if (!hooks.has(base)) return new Response("", { status: 404 });
    hooks.get(base).push(JSON.parse(init.body)); return new Response(null, { status: 204 });
  }
  if (url.startsWith("https://gateway.discord.gg/")) {
    const handlers = {};
    const ws = { accept() {}, addEventListener(t, f) { handlers[t] = f; if (t === "message") setTimeout(() => f({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }) }), 1); },
      send(m) { const o = JSON.parse(m); ws.identified = o; setTimeout(() => handlers.message({ data: JSON.stringify({ op: 0, t: "READY", d: {} }) }), 1); }, close() {} };
    globalThis.lastWs = ws;
    return { status: 101, webSocket: ws };
  }
  throw new Error("unexpected fetch " + url);
};
function reset() { listings = []; calls = []; sent = []; dmBlocked = new Set(); hooks = new Map(); rateLimitAfter = Infinity; _resetCards(); }

async function addRule(e, id, kind, collection, template, type = "any", value = null, schema = "") {
  const D = await db(e);
  await D.prepare("INSERT INTO alert_rules (discord_id, kind, collection, schema_name, template_id, rule_type, rule_value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(id, kind, collection, schema, template, type, value, NOW).run();
}
async function setMethod(e, id, method, webhook = "") {
  const D = await db(e);
  await D.prepare("INSERT INTO alert_settings (discord_id, method, webhook, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (discord_id) DO UPDATE SET method = excluded.method, webhook = excluded.webhook").bind(id, method, webhook, NOW).run();
}

/* ---------- signatures ---------- */
test("only requests signed by Discord are answered", async () => {
  reset(); const e = env();
  assert.equal((await ask(e, { type: 1 })).j.type, 1);
  assert.equal((await worker.fetch(await signed({ type: 1 }, { bad: true }), e, {})).status, 401);
  assert.equal((await worker.fetch(await signed({ type: 1 }, { ts: Math.floor(Date.now() / 1000) - 3600 }), e, {})).status, 401);
  const noSig = new Request("https://bot.bongsleyinstitute.com/interactions", { method: "POST", body: "{}" });
  assert.equal((await worker.fetch(noSig, e, {})).status, 401);
  assert.equal((await worker.fetch(new Request("https://bot.bongsleyinstitute.com/other"), e, {})).status, 404);
});

/* ---------- commands ---------- */
test("/help is private and never asks for keys", async () => {
  reset(); const { j } = await ask(env(), cmd("help"));
  assert.equal(j.type, 4); assert.equal(j.data.flags, 64);
  assert.match(j.data.content, /never ask for your keys/);
});

test("/alerts shows counts, pauses and queues a test", async () => {
  reset(); const e = env();
  let { j } = await ask(e, cmd("alerts"));
  assert.match(j.data.content, /don't have any listing alerts/);
  await addRule(e, ME, "faded", "fadedmonsuta", 100); await addRule(e, ME, "wax", "alien.worlds", 0);
  ({ j } = await ask(e, cmd("alerts")));
  assert.match(j.data.content, /1 Faded card .* 1 WAX alert/); assert.equal(j.data.flags, 64);
  assert.equal(j.data.components[0].components[0].custom_id, "alerts:pause");
  ({ j } = await ask(e, { type: 3, data: { custom_id: "alerts:pause" }, member: { user: { id: ME } } }));
  assert.equal(j.type, 7); assert.match(j.data.content, /All alerts are paused/);
  ({ j } = await ask(e, { type: 3, data: { custom_id: "alerts:test" }, member: { user: { id: ME } } }));
  assert.match(j.data.content, /on its way/);
  ({ j } = await ask(e, { type: 3, data: { custom_id: "alerts:test" }, member: { user: { id: ME } } }));
  assert.match(j.data.content, /already on its way/);
  const q = await (await db(e)).prepare("SELECT COUNT(*) AS n FROM notify_queue").first(); assert.equal(q.n, 1);
});

test("/price finds a card by autocomplete and shows fair price, confidence and cheapest listing", async () => {
  reset(); const e = env();
  const ac = await ask(e, { type: 4, data: { name: "price", options: [{ name: "card", value: "marb", focused: true }] } });
  assert.equal(ac.j.type, 8); assert.equal(ac.j.data.choices[0].value, "200"); assert.match(ac.j.data.choices[0].name, /Marble Slab · Marble · Collab Promos \(#200\)/);
  const { j } = await ask(e, cmd("price", [{ name: "card", value: "100" }]));
  const em = j.data.embeds[0];
  assert.equal(em.title, "I Gotta Rock"); assert.match(em.url, /prices\/\?card=100$/);
  assert.match(em.fields[0].value, /4\.2 WAX/);
  assert.equal(em.fields[1].name, "Confidence: Good"); assert.match(em.fields[1].value, /400 sales to 80 buyers in the last 90 days/);
  assert.match(em.fields[2].value, /4\.1 WAX/);
  assert.ok(em.thumbnail.url.startsWith("https://atomichub-ipfs.com/ipfs/Qm"));
  const miss = await ask(e, cmd("price", [{ name: "card", value: "zzzz nothing" }]));
  assert.match(miss.j.data.content, /couldn't find/);
});

test("/trader only shows people on the Trading List, and only their public wallets", async () => {
  reset(); const e = env(), D = await db(e);
  await D.batch([
    D.prepare("INSERT INTO users (discord_id, username, listed, created_at, updated_at) VALUES (?, 'Marklar', 1, 1, 1)").bind(ME),
    D.prepare("INSERT INTO users (discord_id, username, listed, created_at, updated_at) VALUES (?, 'Hidden', 0, 1, 1)").bind(YOU),
    D.prepare("INSERT INTO wallets (account, discord_id, source, created_at, public) VALUES ('.iqy.wam', ?, 'verified', 1, 1)").bind(ME),
    D.prepare("INSERT INTO wallets (account, discord_id, source, created_at, public) VALUES ('marklarprize', ?, 'verified', 1, 0)").bind(ME),
    D.prepare("INSERT INTO wallets (account, discord_id, source, created_at, public) VALUES ('hiddenone123', ?, 'verified', 1, 1)").bind(YOU)
  ]);
  let { j } = await ask(e, cmd("trader", [{ name: "wallet", value: ".iqy.wam" }], YOU));
  assert.match(j.data.content, /Marklar.*\.iqy\.wam` ✅/); assert.doesNotMatch(j.data.content, /marklarprize/);
  assert.deepEqual(j.data.allowed_mentions, { parse: [] });      // never pings
  ({ j } = await ask(e, cmd("trader", [{ name: "wallet", value: "marklarprize" }], YOU)));
  assert.match(j.data.content, /isn't on the Trading List/);
  ({ j } = await ask(e, cmd("trader", [{ name: "wallet", value: "hiddenone123" }], ME)));
  assert.match(j.data.content, /isn't on the Trading List/);
  ({ j } = await ask(e, cmd("trader", [{ name: "user", value: YOU }], ME)));
  assert.match(j.data.content, /isn't on the Trading List/);
  ({ j } = await ask(e, cmd("trader", [], YOU)));
  assert.match(j.data.content, /You're not on the Trading List/); assert.equal(j.data.flags, 64);
});

/* ---------- alerts ---------- */
test("listings are read correctly: price per copy, mixed listings and other tokens left out", () => {
  const l = readListing(sale(1, 100, 5, { copies: 3 }));
  assert.equal(l.per, 5); assert.equal(l.copies, 3); assert.equal(l.template, 100);
  const mixed = sale(2, 100, 5, { copies: 2 }); mixed.assets[1].template.template_id = "200";
  assert.equal(readListing(mixed), null);
  const usdc = sale(3, 100, 5); usdc.price.token_symbol = "USDC"; assert.equal(readListing(usdc), null);
});

test("rules: any price, at or below a price, and a percent of fair price", () => {
  const cards = { byId: new Map([[100, { typ: 4.2 }], [200, { typ: 16.5 }]]) };
  const rules = [
    { discord_id: ME, kind: "faded", collection: "fadedmonsuta", schema_name: "", template_id: 100, rule_type: "max", rule_value: 4 },
    { discord_id: YOU, kind: "faded", collection: "fadedmonsuta", schema_name: "", template_id: 100, rule_type: "pct", rule_value: 100 },
    { discord_id: ME, kind: "faded", collection: "fadedmonsuta", schema_name: "", template_id: 200, rule_type: "any", rule_value: null },
    { discord_id: YOU, kind: "wax", collection: "alien.worlds", schema_name: "tool.worlds", template_id: 0, rule_type: "max", rule_value: 10 }
  ];
  const ls = [readListing(sale(1, 100, 4)), readListing(sale(2, 100, 4.3)), readListing(sale(3, 200, 999)),
    readListing(sale(4, 5, 9, { col: "alien.worlds", schema: "tool.worlds" })), readListing(sale(5, 6, 9, { col: "alien.worlds", schema: "land.worlds" }))];
  const m = matches(ls, rules, cards);
  assert.deepEqual(m.get(ME).map(x => x.l.sale), ["1", "3"]);      // 4 WAX ok, 4.3 too much; any price
  assert.deepEqual(m.get(YOU).map(x => x.l.sale), ["1", "4"]);     // <= 100% of 4.2; tool.worlds only
});

test("every match is sent, 10 listings per message", () => {
  const list = Array.from({ length: 25 }, (_, k) => ({ l: readListing(sale(k + 1, 100, 1)), r: { rule_type: "any" } }));
  const msgs = alertMessages(list, null);
  assert.equal(msgs.length, 3); assert.deepEqual(msgs.map(m => m.embeds.length), [10, 10, 5]);
  assert.match(msgs[0].content, /25 new listings .*message 1 of 3/);
});

test("a run: registers commands once, connects once, DMs matches, and never repeats a listing", async () => {
  reset(); const e = env();
  await addRule(e, ME, "faded", "fadedmonsuta", 100, "max", 5);
  await addRule(e, YOU, "faded", "fadedmonsuta", 200, "pct", 90);
  listings = [sale(1, 100, 4.5), sale(2, 100, 6), sale(3, 200, 14), sale(4, 200, 16), sale(5, 300, 1)];
  const out = await tick(e, NOW);
  assert.equal(out.commands, "registered"); assert.equal(out.identified, "ok");
  assert.equal(globalThis.lastWs.identified.op, 2); assert.equal(globalThis.lastWs.identified.d.token, "tok");
  assert.equal(out.alerts.listings, 5); assert.equal(out.alerts.sent, 2);
  const toMe = sent.find(s => s.to === "dm-" + ME), toYou = sent.find(s => s.to === "dm-" + YOU);
  assert.deepEqual(toMe.embeds.map(x => x.url.split("/").pop()), ["1"]);
  assert.deepEqual(toYou.embeds.map(x => x.url.split("/").pop()), ["3"]);       // 14 <= 90% of 16.5 (14.85); 16 isn't
  assert.match(toMe.embeds[0].description, /4\.5 WAX/); assert.match(toMe.embeds[0].description, /Fair price 4\.2 WAX \(Good confidence\)/);
  assert.deepEqual(toMe.allowed_mentions, { parse: [] });
  // the next minute: same listings again (overlap) plus one new one -> only the new one, and no second registration or connection
  calls = []; sent = [];
  listings.push(sale(6, 100, 3, { created: NOW + 30000 }));
  const out2 = await tick(e, NOW + 60000);
  assert.equal(out2.commands, undefined); assert.equal(out2.identified, undefined);
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].embeds.map(x => x.url.split("/").pop()), ["6"]);
  assert.equal(calls.filter(c => c.includes("/users/@me/channels")).length, 0);   // DM channel remembered
});

test("closed DMs fall back to a ping in the channel with how to fix it (once a day)", async () => {
  reset(); const e = env();
  await addRule(e, ME, "faded", "fadedmonsuta", 100);
  dmBlocked.add(ME);
  listings = [sale(1, 100, 4)];
  await tick(e, NOW);
  assert.equal(sent.length, 1); assert.equal(sent[0].to, "c2");
  assert.match(sent[0].content, new RegExp("^<@" + ME + "> ")); assert.match(sent[0].content, /couldn't DM you/);
  assert.deepEqual(sent[0].allowed_mentions, { users: [ME] });
  const s = await (await db(e)).prepare("SELECT status FROM alert_settings WHERE discord_id = ?").bind(ME).first();
  assert.match(s.status, /posted in #bongsley-bot-notifications/);
  sent = []; listings.push(sale(2, 100, 4, { created: NOW + 30000 }));
  await tick(e, NOW + 60000);
  assert.equal(sent.length, 1); assert.doesNotMatch(sent[0].content, /couldn't DM you/);    // the how-to note only once a day
});

test("webhooks and channel pings work; a deleted webhook falls back to a DM and is forgotten", async () => {
  reset(); const e = env();
  const hook = "https://discord.com/api/webhooks/123456/abcdefghijklmnopqrstuvwxyz";
  hooks.set(hook, []);
  await addRule(e, ME, "faded", "fadedmonsuta", 100); await setMethod(e, ME, "webhook", hook);
  await addRule(e, YOU, "faded", "fadedmonsuta", 100); await setMethod(e, YOU, "channel");
  listings = [sale(1, 100, 4)];
  await tick(e, NOW);
  assert.equal(hooks.get(hook).length, 1); assert.equal(hooks.get(hook)[0].username, "Bongsley alerts");
  assert.equal(sent.length, 1); assert.equal(sent[0].to, "c2"); assert.match(sent[0].content, new RegExp("^<@" + YOU + ">"));
  hooks.delete(hook); sent = [];
  listings.push(sale(2, 100, 4, { created: NOW + 30000 }));
  await tick(e, NOW + 60000);
  assert.equal(sent.filter(s => s.to === "dm-" + ME).length, 1);
  const s = await (await db(e)).prepare("SELECT method, webhook, status FROM alert_settings WHERE discord_id = ?").bind(ME).first();
  assert.equal(s.method, "dm"); assert.equal(s.webhook, ""); assert.match(s.status, /webhook doesn't exist/);
});

test("paused alerts send nothing; tests from the site are delivered", async () => {
  reset(); const e = env(), D = await db(e);
  await addRule(e, ME, "faded", "fadedmonsuta", 100);
  await D.prepare("INSERT INTO alert_settings (discord_id, paused, updated_at) VALUES (?, 1, 1)").bind(ME).run();
  await D.prepare("INSERT INTO notify_queue (discord_id, kind, payload, created_at) VALUES (?, 'test', '{}', ?)").bind(ME, NOW).run();
  listings = [sale(1, 100, 4)];
  const out = await tick(e, NOW);
  assert.equal(sent.length, 1); assert.match(sent[0].content, /Test from the Bongsley bot/);
  assert.equal(out.alerts.listings, 0);
  assert.equal((await D.prepare("SELECT COUNT(*) AS n FROM notify_queue").first()).n, 0);
});

test("when Discord says slow down, the rest waits for the next minute instead of being lost", async () => {
  reset(); const e = env();
  for (let k = 0; k < 5; k++) await addRule(e, "30000000000000000" + k, "faded", "fadedmonsuta", 100);
  listings = [sale(1, 100, 4)];
  // registering commands and the first DM go through, then Discord answers "too many requests"
  rateLimitAfter = 3;
  const out = await tick(e, NOW);
  assert.ok(out.alerts.queued >= 3, JSON.stringify(out.alerts));
  const D = await db(e);
  const waiting = (await D.prepare("SELECT COUNT(*) AS n FROM notify_queue WHERE kind = 'alert'").first()).n;
  assert.equal(waiting, out.alerts.queued);
  rateLimitAfter = Infinity; sent = [];
  const out2 = await tick(e, NOW + 60000);
  assert.equal(out2.alerts.sent, waiting); assert.equal((await D.prepare("SELECT COUNT(*) AS n FROM notify_queue").first()).n, 0);
});

test("a run stays inside the free plan: few outside calls and database queries, and little computing", async () => {
  reset(); const e = env(), D = await db(e);
  await D.prepare("INSERT INTO bot_state (k, v) VALUES ('commands', 'x'), ('identified', '1')").run();
  for (let k = 0; k < 100; k++) await addRule(e, ME, "faded", "fadedmonsuta", 1000 + k, k % 2 ? "pct" : "max", k % 2 ? 80 : 50);
  for (let k = 0; k < 20; k++) await addRule(e, YOU, "wax", "col" + k, 0, "max", 5);
  listings = Array.from({ length: 120 }, (_, k) => sale(k + 1, 1000 + (k % 100), 10 + k, { created: NOW - 50000 + k }));
  e.DB.resetCount();
  const t0 = performance.now();
  const out = await tick(e, NOW);
  const ms = performance.now() - t0;
  assert.equal(out.alerts.listings, 50);
  const outside = calls.length;
  assert.ok(outside <= 50, "outside calls: " + outside);
  assert.ok(e.DB.queries <= 20, "database queries: " + e.DB.queries);
  console.log(`  run with 120 rules and 50 listings: ${outside} outside calls, ${e.DB.queries} database queries, ${ms.toFixed(1)} ms (includes the test database)`);
});

test("nobody is alerted about their own listing", async () => {
  reset(); const e = env();
  await addRule(e, ME, "faded", "fadedmonsuta", 100, "any");
  await addRule(e, YOU, "faded", "fadedmonsuta", 100, "any");
  const D = await db(e);
  await D.prepare("INSERT INTO wallets (account, discord_id, source, verified_at, created_at) VALUES ('marklarxnfts', ?, 'verified', 1, 1)").bind(ME).run();
  listings = [sale(1, 100, 4, { seller: "marklarxnfts" }), sale(2, 100, 5)];
  await tick(e, NOW);
  const toMe = sent.find(s => s.to === "dm-" + ME), toYou = sent.find(s => s.to === "dm-" + YOU);
  assert.deepEqual(toMe.embeds.map(x => x.url.split("/").pop()), ["2"]);
  assert.deepEqual(toYou.embeds.map(x => x.url.split("/").pop()), ["1", "2"]);
});
