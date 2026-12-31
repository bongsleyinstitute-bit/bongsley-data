// node scripts/test-price-estimates.mjs  (also run by the daily job before it writes anything)
import assert from "node:assert/strict";
import { estimateFromSales, weightedPercentile, usdLookup, similarEstimate, readSale, DAY } from "./price-estimates.mjs";
const now = Date.UTC(2026, 11, 30);
// percentiles
assert.equal(weightedPercentile([{ v: 10, w: 1 }, { v: 20, w: 1 }], 0.5), 15);
assert.equal(weightedPercentile([{ v: 10, w: 1 }, { v: 20, w: 1 }, { v: 30, w: 1 }], 0.5), 20);
assert.equal(weightedPercentile([{ v: 1, w: 1 }, { v: 100, w: 1 }, { v: 100, w: 1 }, { v: 100, w: 1 }, { v: 10000, w: 1 }], 0.5), 100, "outliers don't move the median");
// recent sales weigh more
const e1 = estimateFromSales([[now - 1 * DAY, 100, 1], [now - 360 * DAY, 10, 1]], { now });
assert.ok(e1.typ > 50, "recent sale dominates: " + e1.typ);
// multi-copy sale counts per copy
const e2 = estimateFromSales([[now - DAY, 10, 3, "a"], [now - DAY, 40, 1, "b"]], { now });
assert.equal(e2.typ, 10, "3 copies at 10 outweigh 1 at 40");
// USD adjustment: WAX was worth twice as much then -> old sale worth twice the WAX today
const usd = { "2025-12-30": 0.02, "2026-12-30": 0.01 };
const at = usdLookup(usd);
assert.equal(at(Date.UTC(2025, 11, 30)), 0.02); assert.equal(at(Date.UTC(2026, 0, 4)), 0.02, "nearest day within 10 days"); assert.equal(at(Date.UTC(2026, 5, 1)), null);
const e3 = estimateFromSales([[Date.UTC(2025, 11, 30), 50, 1]], { now, usdAt: at, usdNow: 0.01 });
assert.equal(e3.typ, 100); assert.equal(e3.conf, "r"); assert.equal(e3.min, 50, "lowest/highest sale stay in WAX at the time");
// confidence: Good = 5+ sales in 90 days to 2+ buyers; Fair = 3+ sales in 6 months
const many = Array.from({ length: 6 }, (_, i) => [now - i * 5 * DAY, 20 + i, 1, "buyer" + (i % 2)]);
const em = estimateFromSales(many, { now });
assert.equal(em.conf, "g"); assert.equal(em.n90, 6); assert.equal(em.b90, 2);
assert.equal(estimateFromSales(many.map(s => [s[0], s[1], 1, "buyer0"]), { now }).conf, "f", "one buyer is not Good");
assert.equal(estimateFromSales(many.slice(0, 4), { now }).conf, "f", "4 sales in 90 days is Fair");
assert.equal(estimateFromSales(many.slice(0, 3).map(s => [s[0] - 100 * DAY, s[1], 1, s[3]]), { now }).conf, "f", "3 sales in 6 months is Fair");
assert.equal(estimateFromSales(many.slice(0, 2).map(s => [s[0] - 100 * DAY, s[1], 1, s[3]]), { now }).conf, "r", "2 sales in 6 months is Rough");
// one buyer counts for at most 4 copies a day: a sweep of 10 by one wallet is 4, not Good
assert.equal(estimateFromSales([[now - DAY, 30, 10, "w1"]], { now }).n90, 4);
// 10 copies bought by 7 different wallets all count
const seven = Array.from({ length: 10 }, (_, i) => [now - DAY, 30, 1, "w" + (i % 7)]);
assert.equal(estimateFromSales(seven, { now }).n90, 10); assert.equal(estimateFromSales(seven, { now }).conf, "g");
assert.equal(estimateFromSales([], { now }), null);
// similar cards
const all = [{ id: 1, schema: "a", rarity: "Rare" }, { id: 2, schema: "a", rarity: "Rare" }, { id: 3, schema: "a", rarity: "Rare" }, { id: 4, schema: "a", rarity: "Rare" }, { id: 5, schema: "a", rarity: "Epic" }];
const est = { 1: { typ: 10, conf: "g" }, 2: { typ: 20, conf: "f" }, 3: { typ: 30, conf: "r" }, 5: { typ: 999, conf: "g" } };
const s4 = similarEstimate(all[3], all, est);
assert.equal(s4.typ, 20); assert.equal(s4.conf, "s"); assert.equal(s4.similar, 3); assert.equal(s4.peers.length, 3);
assert.equal(similarEstimate({ id: 9, schema: "b", rarity: "x" }, all, est), null);
// reading sales
const asset = (t, c = "fadedmonsuta") => ({ collection: { collection_name: c }, template: t ? { template_id: String(t) } : null });
const price = { amount: "300000000", token_precision: 8, token_symbol: "WAX" };
assert.deepEqual(readSale({ price, assets: [asset(5)] }, "fadedmonsuta"), { kind: "ok", template: "5", perCopy: 3, copies: 1 });
assert.deepEqual(readSale({ price, assets: [asset(5)], buyer: "bob", seller: "amy" }, "fadedmonsuta"), { kind: "ok", template: "5", perCopy: 3, copies: 1, buyer: "bob" });
assert.equal(readSale({ price, assets: [asset(5)], buyer: "amy", seller: "amy" }, "fadedmonsuta").kind, "self", "selling to yourself doesn't count");
assert.deepEqual(readSale({ price, assets: [asset(5), asset(5), asset(5)] }, "fadedmonsuta"), { kind: "ok", template: "5", perCopy: 1, copies: 3 });
assert.equal(readSale({ price, assets: [asset(5), asset(6)] }, "fadedmonsuta").kind, "mixed");
assert.equal(readSale({ price: { ...price, token_symbol: "USD" }, assets: [asset(5)] }, "fadedmonsuta").kind, "skip");
// one buyer sweeping 12 copies on one day counts as 4 (in one sale or many), and isn't "Good"
const sweep = Array.from({ length: 12 }, () => [now - 2 * DAY, 300, 1, "whale"]);
assert.equal(estimateFromSales(sweep, { now }).n90, 4); assert.equal(estimateFromSales(sweep, { now }).conf, "f");
assert.equal(estimateFromSales([[now - 2 * DAY, 300, 12, "whale"]], { now }).n90, 4);
// the cap also limits a sweep's pull on the price: 12 copies at 1 WAX by one buyer vs 5 single sales at 100 by others
const pull = estimateFromSales([[now - DAY, 1, 12, "whale"], ...Array.from({ length: 5 }, (_, i) => [now - DAY, 100, 1, "p" + i])], { now });
assert.equal(pull.typ, 100, "the sweep counts as 4 copies, so the 5 other sales still set the typical price");
// the dollar adjustment is capped at 3x either way
const e4 = estimateFromSales([[Date.UTC(2025, 11, 30), 50, 1]], { now, usdAt: () => 0.30, usdNow: 0.01 });
assert.equal(e4.typ, 150, "capped at 3x");
const e5 = estimateFromSales([[Date.UTC(2025, 11, 30), 90, 1]], { now, usdAt: () => 0.001, usdNow: 0.01 });
assert.equal(e5.typ, 30, "capped at 1/3");
// rarely sold cards: older sales still shape the range
const rareSales = [[now - 10 * DAY, 70, 1], [now - 300 * DAY, 40, 1], [now - 400 * DAY, 50, 1], [now - 500 * DAY, 60, 1], [now - 600 * DAY, 45, 1]];
const er = estimateFromSales(rareSales, { now });
assert.equal(er.conf, "r"); assert.ok(er.low < er.high, "rough cards get a real range: " + er.low + " - " + er.high);
console.log("price estimate tests passed");
