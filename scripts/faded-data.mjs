// Daily Faded Monsuta data for the site's collector tools and the history exporter:
//   data/faded-templates.json  every template: name, set (schema), rarity, max supply, minted, burned
//   data/faded-prices.json     last 365 days of single-card sales per template, plus current lowest listing
//   data/wax-usd.json          daily WAX price in US dollars (kept and added to each day; older days filled once)
//   data/faded-old-sales.json  up to 30 sales older than a year, for cards that rarely sell (refreshed every 2 weeks)
//   data/faded-estimates.json  fair-price estimate per card: low, typical, high, confidence (see price-estimates.mjs)
//   data/faded-cards.json      card names, sets and fair prices in one small file, for the Discord bot
import { readFile, writeFile } from "node:fs/promises";
import { estimateFromSales, similarEstimate, usdLookup, readSale } from "./price-estimates.mjs";
import { setOf, setName, cardName } from "./faded-sets.mjs";
// Bundles of different NFTs stopped being possible in September 2026; mixed sales after this are a data problem.
const MIXED_CUTOFF = Date.UTC(2026, 8, 1);
const COL = "fadedmonsuta";
const AA = ["https://wax.api.atomicassets.io", "https://wax-atomic-api.eosphere.io", "https://wax-atomic.alcor.exchange"];
const sleep = ms => new Promise(r => setTimeout(r, ms));
let hostIx = 0;
async function aa(path) {
  for (let tries = 0; tries < 9; tries++) {
    const host = AA[(hostIx + tries) % AA.length];
    try {
      const r = await fetch(host + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
      if (r.ok) { const j = await r.json(); if (j && j.success !== false && j.data !== undefined) return j.data; }
    } catch (e) {}
    await sleep(600 * (tries + 1));
  }
  throw new Error("All AtomicAssets servers failed for " + path);
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async (_, w) => { while (i < items.length) { const k = i++; hostIx = w; out[k] = await fn(items[k]); await sleep(120); } }));
  return out;
}
const num = (amount, precision) => Number(amount) / 10 ** Number(precision);

// ---- templates ----
const tpl = [];
for (let page = 1; page <= 10; page++) {
  const d = await aa(`/atomicassets/v1/templates?collection_name=${COL}&limit=1000&page=${page}&order=asc&sort=created`);
  tpl.push(...d); if (d.length < 1000) break;
}
const stats = await pool(tpl, 4, t => aa(`/atomicassets/v1/templates/${COL}/${t.template_id}/stats`).catch(() => null));
const templates = tpl.map((t, i) => {
  const im = t.immutable_data || {};
  const st = stats[i];
  return { id: Number(t.template_id), name: String(im.name || t.name || "").slice(0, 80), schema: t.schema.schema_name,
    rarity: String(im.Rarity || im.rarity || "").trim().slice(0, 40), max: Number(t.max_supply), issued: Number(t.issued_supply),
    burned: st ? Number(st.burned) : null, img: String(im.img || "").slice(0, 80) };
});
const missingStats = templates.filter(t => t.burned === null).length;
if (templates.length < 1000 || missingStats > templates.length * 0.05) throw new Error(`Template data looks incomplete (${templates.length} templates, ${missingStats} without stats).`);
await writeFile("data/faded-templates.json", JSON.stringify({ v: 1, asOf: Date.now(), collection: COL, templates }));
console.log("templates:", templates.length, "missing stats:", missingStats);

// ---- sales in the last 365 days ----
const since = Date.now() - 365 * 864e5;
const sales = {};
let bundles = 0, seen = 0, mixedAfter = 0, lastMixed = 0, multiCopy = 0, selfSales = 0;
for (let page = 1; page <= 400; page++) {
  const d = await aa(`/atomicmarket/v1/sales?collection_name=${COL}&state=3&after=${since}&limit=100&page=${page}&sort=updated&order=desc`);
  for (const s of d) {
    seen++;
    const at = Number(s.updated_at_time), r = readSale(s, COL);
    if (r.kind === "mixed") {
      bundles++; if (at > lastMixed) lastMixed = at;
      if (at >= MIXED_CUTOFF) { mixedAfter++; console.log("note: a sale mixing different cards after the September change:", s.sale_id, new Date(at).toISOString()); }
      continue;
    }
    if (r.kind === "self") { selfSales++; continue; }
    if (r.kind !== "ok") continue;
    if (r.copies > 1) multiCopy++;
    (sales[r.template] = sales[r.template] || []).push([at, r.perCopy, r.copies, r.buyer || null]);
  }
  if (d.length < 100) break;
  await sleep(150);
}
const median = a => { const b = a.slice().sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const r4 = x => Math.round(x * 1e4) / 1e4;
const prices = {};
for (const [id, list] of Object.entries(sales)) {
  list.sort((a, b) => b[0] - a[0]);
  const ps = list.map(x => x[1]);
  prices[id] = { n: ps.length, last: r4(ps[0]), lastAt: list[0][0], median: r4(median(ps)), min: r4(Math.min(...ps)), max: r4(Math.max(...ps)),
    recent: list.slice(0, 12).map(x => [x[0], r4(x[1])]) };
}
// ---- current lowest listing per template (single-card WAX listings) ----
const floor = {};
for (let page = 1; page <= 100; page++) {
  const d = await aa(`/atomicmarket/v1/sales?collection_name=${COL}&state=1&limit=100&page=${page}&sort=price&order=asc`);
  for (const s of d) {
    if (s.assets.length !== 1 || !s.assets[0].template || s.listing_symbol !== "WAX") continue;
    const id = s.assets[0].template.template_id, p = r4(num(s.price.amount, s.price.token_precision));
    if (!(id in floor) || p < floor[id][0]) floor[id] = [p, s.sale_id];
  }
  if (d.length < 100) break;
  await sleep(150);
}
await writeFile("data/faded-prices.json", JSON.stringify({ v: 1, asOf: Date.now(), since, salesSeen: seen, bundlesSkipped: bundles, multiCopySales: multiCopy, templates: prices, floor }));
console.log("sales seen:", seen, "self-sales left out:", selfSales, "multi-copy:", multiCopy, "mixed skipped:", bundles, "(after Sept:", mixedAfter + ")", "templates with sales:", Object.keys(prices).length, "listed:", Object.keys(floor).length);

// ---- WAX price in USD, one value per day ----
let usd = { v: 1, days: {} };
try { usd = JSON.parse(await readFile("data/wax-usd.json", "utf8")); } catch (e) {}
try {
  const r = await fetch("https://api.coingecko.com/api/v3/coins/wax/market_chart?vs_currency=usd&days=365&interval=daily", { signal: AbortSignal.timeout(30000) });
  if (r.ok) {
    const j = await r.json();
    for (const [t, p] of j.prices || []) { const d = new Date(t).toISOString().slice(0, 10); if (p > 0) usd.days[d] = Math.round(p * 1e6) / 1e6; }
    usd.asOf = Date.now(); usd.source = "CoinGecko";
    await writeFile("data/wax-usd.json", JSON.stringify(usd));
    console.log("WAX/USD days:", Object.keys(usd.days).length);
  } else console.log("CoinGecko status", r.status, "- WAX prices not updated today");
} catch (e) { console.log("CoinGecko failed - WAX prices not updated today:", e.message); }

// Older WAX prices (before the last year), filled once from public exchange price records (WAXP/USDT ~ USD).
async function backfillUsd() {
  const have = Object.keys(usd.days).sort();
  if (have.length && have[0] <= "2020-01-31") return;
  const add = (t, p, src) => { const d = new Date(t).toISOString().slice(0, 10); if (p > 0 && !usd.days[d]) { usd.days[d] = Math.round(p * 1e6) / 1e6; added[src] = (added[src] || 0) + 1; } };
  const added = {};
  const sources = [
    ["KuCoin", async () => {
      for (const sym of ["WAXP-USDT", "WAX-USDT"]) {
        let end = Math.floor(Date.now() / 1000), got = 0;
        for (let i = 0; i < 6; i++) {
          const r = await fetch(`https://api.kucoin.com/api/v1/market/candles?type=1day&symbol=${sym}&startAt=${end - 1400 * 86400}&endAt=${end}`, { signal: AbortSignal.timeout(20000) });
          if (!r.ok) break;
          const j = await r.json(); const rows = (j && j.data) || [];
          if (!rows.length) break;
          for (const c of rows) add(Number(c[0]) * 1000, Number(c[2]), "KuCoin " + sym);
          got += rows.length; end = Math.min(...rows.map(c => Number(c[0]))) - 86400;
          await sleep(400);
        }
        if (got) return;
      }
    }],
    ["Gate", async () => {
      let to = Math.floor(Date.now() / 1000);
      for (let i = 0; i < 6; i++) {
        const r = await fetch(`https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=WAXP_USDT&interval=1d&from=${to - 990 * 86400}&to=${to}`, { signal: AbortSignal.timeout(20000) });
        if (!r.ok) break;
        const rows = await r.json(); if (!Array.isArray(rows) || !rows.length) break;
        for (const c of rows) add(Number(c[0]) * 1000, Number(c[2]), "Gate");
        to = Math.min(...rows.map(c => Number(c[0]))) - 86400;
        await sleep(400);
      }
    }],
    ["CryptoCompare", async () => {
      const r = await fetch("https://min-api.cryptocompare.com/data/v2/histoday?fsym=WAXP&tsym=USD&limit=2000", { signal: AbortSignal.timeout(20000) });
      if (!r.ok) return; const j = await r.json();
      for (const c of (j && j.Data && j.Data.Data) || []) add(c.time * 1000, c.close, "CryptoCompare");
    }]
  ];
  for (const [name, fn] of sources) {
    try { await fn(); } catch (e) { console.log("WAX price history:", name, "failed:", e.message); }
    const first = Object.keys(usd.days).sort()[0];
    if (first && first <= "2020-06-30") break;
  }
  if (Object.keys(added).length) {
    usd.older = added; await writeFile("data/wax-usd.json", JSON.stringify(usd));
    const d = Object.keys(usd.days).sort(); console.log("WAX price history filled:", JSON.stringify(added), "now", d.length, "days from", d[0]);
  } else console.log("WAX price history: no older days found today");
}
await backfillUsd();

// ---- older sales for cards that rarely sell (kept for 2 weeks, refreshed a few hundred at a time) ----
let old = { v: 1, templates: {} };
try { old = JSON.parse(await readFile("data/faded-old-sales.json", "utf8")); } catch (e) {}
const nowMs = Date.now(), recentCount = id => (sales[id] || []).filter(x => x[0] >= nowMs - 182 * 864e5).length;
const needOld = templates.filter(t => t.issued - (t.burned || 0) > 1 && recentCount(t.id) < 3)
  .filter(t => !old.templates[t.id] || old.templates[t.id].at < nowMs - 14 * 864e5)
  .slice(0, 400);
await pool(needOld, 4, async t => {
  try {
    const d = await aa(`/atomicmarket/v1/sales?collection_name=${COL}&template_id=${t.id}&state=3&before=${since}&limit=30&page=1&sort=updated&order=desc`);
    const list = [];
    for (const s of d) { const r = readSale(s, COL); if (r.kind === "ok" && String(r.template) === String(t.id)) list.push([Number(s.updated_at_time), Math.round(r.perCopy * 1e4) / 1e4, r.copies]); }
    old.templates[t.id] = { at: nowMs, sales: list };
  } catch (e) {}
});
old.asOf = nowMs;
await writeFile("data/faded-old-sales.json", JSON.stringify(old));
console.log("older sales refreshed for", needOld.length, "cards; cached for", Object.keys(old.templates).length);

// ---- fair-price estimates ----
const usdAt = usdLookup(usd.days), lastDay = Object.keys(usd.days).sort().pop(), usdNow = lastDay ? usd.days[lastDay] : null;
const est = {};
for (const t of templates) {
  const all = (sales[t.id] || []).concat(((old.templates[t.id] || {}).sales) || []);
  const e = estimateFromSales(all, { now: nowMs, usdAt, usdNow });
  if (e) est[t.id] = e;
}
for (const t of templates) if (!est[t.id]) { const e = similarEstimate(t, templates, est); if (e) est[t.id] = e; }
// compact: [low, typical, high, confidence, sales 90d, sales 6mo, sales total, lowest sale, its time, highest sale, its time,
//           last sale time, similar cards, buyers 90d, buyers 6mo, similar cards that sold most recently]
// (sales 90d / 6mo count copies, at most 4 per buyer per day)
const compact = {};
for (const [id, e] of Object.entries(est)) compact[id] = [e.low, e.typ, e.high, e.conf, e.n90, e.n180, e.nAll, e.min ?? null, e.minAt ?? null, e.max ?? null, e.maxAt ?? null, e.lastAt ?? null, e.similar ?? null, e.b90 ?? 0, e.b180 ?? 0, e.peers ?? null];
const counts = Object.values(est).reduce((m, e) => (m[e.conf] = (m[e.conf] || 0) + 1, m), {});
await writeFile("data/faded-estimates.json", JSON.stringify({ v: 1, asOf: nowMs, usdNow, usdDay: lastDay, halfLifeDays: 90, mixedCutoff: MIXED_CUTOFF, lastMixedSale: lastMixed || null, mixedAfterCutoff: mixedAfter, templates: compact }));
console.log("estimates:", Object.keys(est).length, JSON.stringify(counts));

// ---- one small file for the Discord bot's /price command and alerts ----
// [name, set, rarity, low, typical, high, confidence, sales 90d, buyers 90d, sales 6mo, image, last sale, similar cards]
const bot = {};
for (const t of templates) {
  if (t.issued - (t.burned || 0) <= 0) continue;
  const e = est[t.id];
  bot[t.id] = [cardName(t), setName(setOf(t)), t.rarity || "", e ? e.low : null, e ? e.typ : null, e ? e.high : null, e ? e.conf : null,
    e ? e.n90 : 0, e ? e.b90 || 0 : 0, e ? e.n180 : 0, t.img || "", e ? e.lastAt || null : null, e ? e.similar || 0 : 0];
}
await writeFile("data/faded-cards.json", JSON.stringify({ v: 1, asOf: nowMs, usdNow, cards: bot }));
console.log("bot card file:", Object.keys(bot).length, "cards");
