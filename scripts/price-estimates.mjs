/* Fair-price estimates for each card from its past sales (used by faded-data.mjs; tested by test-price-estimates.mjs).

   Price Estimate Method (also explained on the site):
   1. Every sale of the card counts. A sale of several copies of the same card counts as that many copies at their
      average price, but one buyer counts for at most 4 copies a day (enough for a deck), so a sweep can't drown out
      everyone else. A wallet selling to itself doesn't count at all. Sales mixing different cards are left out before
      the September 2026 change (when bundling different NFTs stopped); after it there shouldn't be any, so any found
      are counted as a data problem.
   2. Each sale is turned into US dollars using WAX's price on the day it sold, then back into WAX at today's price.
      That keeps old sales fair even though WAX's dollar value changed. The change is capped at 3x up or down:
      card prices in WAX don't follow WAX's dollar price fully, so a years-old sale can't balloon.
   3. Newer sales count more: a sale's weight halves every 90 days (a sale 90 days ago counts half, 180 days a quarter).
      For cards that rarely sell (Rough), it halves every year instead, so one recent sale doesn't drown out the rest.
   4. Low, typical and high are the weighted 25th, 50th (median) and 75th percentiles, so one odd sale
      (a 1-WAX dump, or a wallet selling to itself) can't swing the estimate.
   5. Confidence counts copies sold the same way (at most 4 per buyer per day):
      Good = 5+ sales in the last 90 days, to at least 2 different buyers. Fair = 3+ sales in the last 6 months.
      Rough = fewer than that (older sales carry it). No sales = estimated from cards of the same set and rarity. */

export const DAY = 864e5;
export const HALF_LIFE_DAYS = 90;
export const RARE_HALF_LIFE_DAYS = 365;
export const MAX_ADJUST = 3;
export const PER_BUYER_DAY = 4;      // most copies one buyer counts for on one day
export const GOOD = { sales: 5, buyers: 2, days: 90 }, FAIR = { sales: 3, days: 182 };   // lowered Dec 31: Faded is a thin market

/* usdDays: { "2026-12-30": 0.0123, ... }. Returns a function giving the WAX price in USD for a time,
   using the nearest stored day within 10 days, or null. */
export function usdLookup(usdDays) {
  const days = Object.keys(usdDays || {}).filter(d => usdDays[d] > 0).sort();
  const at = d => usdDays[d];
  return ms => {
    if (!days.length) return null;
    const key = new Date(ms).toISOString().slice(0, 10);
    if (usdDays[key] > 0) return at(key);
    // binary search for the nearest day
    let lo = 0, hi = days.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (days[mid] < key) lo = mid + 1; else hi = mid; }
    let best = null, bestGap = Infinity;
    for (const i of [lo - 1, lo]) {
      if (i < 0 || i >= days.length) continue;
      const gap = Math.abs(Date.parse(days[i]) - Date.parse(key)) / DAY;
      if (gap < bestGap) { bestGap = gap; best = days[i]; }
    }
    return best && bestGap <= 10 ? at(best) : null;
  };
}

export function weightedPercentile(items, q) {     // items: [{v, w}]
  const a = items.filter(x => x.w > 0 && isFinite(x.v)).sort((x, y) => x.v - y.v);
  if (!a.length) return null;
  const total = a.reduce((s, x) => s + x.w, 0);
  let run = 0;
  for (let i = 0; i < a.length; i++) {
    const next = run + a[i].w;
    if (next / total >= q) {
      // smooth between neighbours so two equal-weight sales give their midpoint for the median
      if (Math.abs(next / total - q) < 1e-9 && i + 1 < a.length) return (a[i].v + a[i + 1].v) / 2;
      return a[i].v;
    }
    run = next;
  }
  return a[a.length - 1].v;
}

const r4 = x => x == null ? null : Math.round(x * 1e4) / 1e4;

/* sales: [[timeMs, waxPerCopy, copies, buyer?], ...]. Returns null when there are no sales.
   Sales without a buyer (old cached ones) count as different buyers. */
export function estimateFromSales(sales, { now = Date.now(), usdAt = () => null, usdNow = null } = {}) {
  const list = (sales || []).filter(s => s && s[1] > 0 && s[0] > 0).sort((a, b) => a[0] - b[0]);
  if (!list.length) return null;
  const items = [];
  let minS = null, maxS = null, lastAt = 0, adjusted = 0, n90 = 0, n180 = 0;
  const used = new Map(), buyers90 = new Set(), buyers180 = new Set();
  list.forEach(([at, wax, copiesRaw, buyer], ix) => {
    const age = Math.max(0, (now - at) / DAY), day = new Date(at).toISOString().slice(0, 10);
    const who = buyer || "?" + ix, key = day + "|" + who;
    const copies = Math.min(Math.max(1, copiesRaw || 1), PER_BUYER_DAY - (used.get(key) || 0));
    if (copies <= 0) return;                       // this buyer already counted 4 copies today
    used.set(key, (used.get(key) || 0) + copies);
    if (age <= GOOD.days) { n90 += copies; buyers90.add(who); }
    if (age <= FAIR.days) { n180 += copies; buyers180.add(who); }
    if (at > lastAt) lastAt = at;
    if (!minS || wax < minS[0]) minS = [wax, at];
    if (!maxS || wax > maxS[0]) maxS = [wax, at];
    let v = wax;
    const then = usdAt(at);
    if (then && usdNow) {
      const f = Math.min(MAX_ADJUST, Math.max(1 / MAX_ADJUST, then / usdNow));
      v = wax * f; if (Math.abs(f - 1) > 0.001) adjusted++;
    }
    items.push({ v, copies, age });
  });
  const conf = n90 >= GOOD.sales && buyers90.size >= GOOD.buyers ? "g" : n180 >= FAIR.sales ? "f" : "r";
  const half = conf === "r" ? RARE_HALF_LIFE_DAYS : HALF_LIFE_DAYS;
  for (const it of items) it.w = it.copies * Math.pow(0.5, it.age / half);
  const low = weightedPercentile(items, 0.25), typ = weightedPercentile(items, 0.5), high = weightedPercentile(items, 0.75);
  return { low: r4(low), typ: r4(typ), high: r4(high), conf, n90, n180, b90: buyers90.size, b180: buyers180.size, nAll: list.length,
    min: r4(minS[0]), minAt: minS[1], max: r4(maxS[0]), maxAt: maxS[1], lastAt, adjusted };
}

/* For cards with no sales at all: the median "typical" price of cards with the same set and rarity that do have
   an estimate (needs at least 3 of them). Returns { low, typ, high, conf:"s", similar:n } or null. */
export function similarEstimate(card, all, estimates) {
  const peers = all.filter(t => t.id !== card.id && t.schema === card.schema && (t.rarity || "") === (card.rarity || "") && estimates[t.id] && estimates[t.id].conf !== "s");
  if (peers.length < 3) return null;
  const typs = peers.map(t => estimates[t.id].typ).sort((a, b) => a - b);
  const q = p => typs[Math.min(typs.length - 1, Math.max(0, Math.round((typs.length - 1) * p)))];
  // the similar cards that sold most recently, so the site can show their sales
  const recent = peers.slice().sort((a, b) => (estimates[b.id].lastAt || 0) - (estimates[a.id].lastAt || 0)).slice(0, 8).map(t => t.id);
  return { low: r4(q(0.25)), typ: r4(q(0.5)), high: r4(q(0.75)), conf: "s", similar: peers.length, peers: recent, n90: 0, n180: 0, nAll: 0 };
}

/* One AtomicMarket sale -> how to count it. Returns { kind: "ok", template, perCopy, copies, buyer }
   or { kind: "mixed" } (different cards in one sale), { kind: "self" } (a wallet selling to itself) or { kind: "skip" }. */
export function readSale(s, collection) {
  if (!s || !s.price || s.price.token_symbol !== "WAX" || !Array.isArray(s.assets) || !s.assets.length) return { kind: "skip" };
  const ids = new Set(), cols = new Set();
  for (const a of s.assets) { cols.add(a.collection && a.collection.collection_name); ids.add(a.template ? String(a.template.template_id) : "none"); }
  if (cols.size !== 1 || !cols.has(collection)) return { kind: "skip" };
  if (ids.size !== 1 || ids.has("none")) return { kind: "mixed" };
  if (s.buyer && s.buyer === s.seller) return { kind: "self" };
  const total = Number(s.price.amount) / 10 ** Number(s.price.token_precision);
  if (!(total > 0)) return { kind: "skip" };
  const out = { kind: "ok", template: [...ids][0], perCopy: total / s.assets.length, copies: s.assets.length };
  if (s.buyer) out.buyer = String(s.buyer);
  return out;
}
