// Daily Faded Monsuta data for the site's collector tools and the history exporter:
//   data/faded-templates.json  every template: name, set (schema), rarity, max supply, minted, burned
//   data/faded-prices.json     last 365 days of single-card sales per template, plus current lowest listing
//   data/wax-usd.json          daily WAX price in US dollars (kept and added to each day)
import { readFile, writeFile } from "node:fs/promises";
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
let bundles = 0, seen = 0;
for (let page = 1; page <= 400; page++) {
  const d = await aa(`/atomicmarket/v1/sales?collection_name=${COL}&state=3&after=${since}&limit=100&page=${page}&sort=updated&order=desc`);
  for (const s of d) {
    seen++;
    if (s.assets.length !== 1 || !s.assets[0].template) { bundles++; continue; }
    if (s.price.token_symbol !== "WAX") continue;
    const id = s.assets[0].template.template_id, p = num(s.price.amount, s.price.token_precision), at = Number(s.updated_at_time);
    (sales[id] = sales[id] || []).push([at, p]);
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
await writeFile("data/faded-prices.json", JSON.stringify({ v: 1, asOf: Date.now(), since, salesSeen: seen, bundlesSkipped: bundles, templates: prices, floor }));
console.log("sales seen:", seen, "templates with sales:", Object.keys(prices).length, "listed:", Object.keys(floor).length);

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
