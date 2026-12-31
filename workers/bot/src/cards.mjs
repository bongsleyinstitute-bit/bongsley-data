/* Faded Monsuta card names and fair prices, from the daily data job (data/faded-cards.json in the
   bongsley-data repository). Kept in memory for 30 minutes; Cloudflare also caches the download. */

export const CARDS_URL = "https://raw.githubusercontent.com/bongsleyinstitute-bit/bongsley-data/main/data/faded-cards.json";
const KEEP_MS = 30 * 60000;
let memo = null;

// [name, set, rarity, low, typical, high, confidence, sales 90d, buyers 90d, sales 6mo, image, last sale, similar cards]
function unpack(id, a) {
  return { id: Number(id), name: a[0], set: a[1], rarity: a[2], low: a[3], typ: a[4], high: a[5], conf: a[6], n90: a[7] || 0, b90: a[8] || 0,
    n180: a[9] || 0, img: a[10] || "", lastAt: a[11] || null, similar: a[12] || 0 };
}

export async function loadCards(b, now = Date.now()) {
  if (memo && now - memo.at < KEEP_MS) return memo.data;
  try {
    if (b) { if (b.left <= 0) return memo ? memo.data : null; b.left--; }
    const r = await fetch(CARDS_URL, { cf: { cacheTtl: 1800, cacheEverything: true }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    if (!j || !j.cards || typeof j.cards !== "object") throw new Error("bad file");
    const byId = new Map();
    for (const [id, a] of Object.entries(j.cards)) byId.set(Number(id), unpack(id, a));
    memo = { at: now, data: { asOf: j.asOf, usdNow: j.usdNow || null, byId, list: [...byId.values()] } };
  } catch (e) {
    console.log("cards file", e && e.message);
    if (!memo) return null;
  }
  return memo.data;
}
export function _resetCards() { memo = null; }

const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
const day = ms => new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
export const confLabel = c => ({ g: "Good", f: "Fair", r: "Rough", s: "Similar cards" }[c.conf] || "Rough");
export function confReason(c) {
  if (c.conf === "g") return plural(c.n90, "sale") + " to " + plural(c.b90, "buyer") + " in the last 90 days";
  if (c.conf === "f") return plural(c.n180, "sale") + " in the last 6 months";
  if (c.conf === "s") return "no sales found; based on " + c.similar + " cards of the same set and rarity";
  return c.n180 ? "only " + plural(c.n180, "sale") + " in the last 6 months; older sales fill in" : "last sold " + (c.lastAt ? day(c.lastAt) : "long ago") + "; older sales fill in";
}
export const fmtW = x => x == null ? "—" : (x >= 100 ? Math.round(x).toLocaleString("en-US") : x >= 10 ? String(Math.round(x * 10) / 10) : String(Math.round(x * 1e4) / 1e4)) + " WAX";
export const imgUrl = img => /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[a-z0-9]{50,70})/.test(img || "") ? "https://atomichub-ipfs.com/ipfs/" + img : /^https:\/\//.test(img || "") ? img : null;

/* Up to 25 cards for the /price autocomplete list. */
export function searchCards(data, q) {
  if (!data) return [];
  q = String(q || "").trim().toLowerCase();
  if (!q) return data.list.filter(c => c.conf !== "s").sort((a, b) => b.n90 - a.n90).slice(0, 25);
  const starts = [], has = [];
  for (const c of data.list) {
    const n = (c.name || "").toLowerCase();
    if (String(c.id) === q || n.startsWith(q) || String(c.id).startsWith(q)) starts.push(c);
    else if (n.includes(q) || (c.set || "").toLowerCase().includes(q)) has.push(c);
    if (starts.length >= 25) break;
  }
  return starts.concat(has).slice(0, 25);
}
export const choiceName = c => (c.name + " · " + [c.rarity, c.set].filter(Boolean).join(" · ") + " (#" + c.id + ")").slice(0, 100);
