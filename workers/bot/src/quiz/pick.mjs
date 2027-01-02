/* Choosing quiz questions.

   A game's questions come in groups (default per 6 questions: 3 price, 2 Hemp Paper, 1 Bongsley). A question's group comes from
   its Source line (anything with "Bongsley" in it is a Bongsley question, anything else a Hemp Paper question). Price questions
   are made from the Price Board, only from cards whose fair price is Good or Fair (Rough guesses aren't reliable answers).
   Solo players get questions they haven't had before first; once they've seen them all, they start over at random. */
import { topicOf } from "../../../shared/quizbank.mjs";
import { discord } from "../discord.mjs";
import { imgUrl } from "../cards.mjs";

export const PRICE_NOTE = "Prices are based on the Bongsley Price Board's fair price, worked out daily from past sales.";
export const TOPICS = ["price", "hemp", "bongsley"];
const TOPIC_SQL = "(CASE WHEN lower(source) LIKE '%bongsley%' THEN 'bongsley' ELSE 'hemp' END)";
const PACKS = /pack|whitelist/i;
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
export { shuffle };

/* How many questions of each group a game of `count` questions gets (largest remainder). */
export function split(mix, count) {
  const keys = TOPICS.filter(k => (mix[k] || 0) > 0), total = keys.reduce((n, k) => n + mix[k], 0);
  if (!total) return { hemp: count };
  const raw = keys.map(k => [k, mix[k] * count / total]), out = {};
  let used = 0;
  for (const [k, v] of raw) { out[k] = Math.floor(v); used += out[k]; }
  raw.sort((a, b) => (b[1] % 1) - (a[1] % 1));
  for (let i = 0; used < count; i = (i + 1) % raw.length) { out[raw[i][0]]++; used++; }
  return out;
}

/* ---------- the current Deans (from the Institute's server roles), kept for 6 hours ---------- */
export async function deansCache(D) {
  const r = await D.prepare("SELECT v FROM bot_state WHERE k = 'deans'").first();
  try { return r ? JSON.parse(r.v) : null; } catch (e) { return null; }
}
export async function refreshDeans(env, D, b, now) {
  const have = await deansCache(D);
  if (have && now - have.at < 6 * 3600e3) return;
  const q = await D.prepare("SELECT answers FROM quiz_questions WHERE kind = 'deans' AND active = 1 LIMIT 1").first();
  if (!q || !env.HOME_GUILD_ID || b.left < 6) return;
  let roles = []; try { roles = JSON.parse(q.answers).roles || []; } catch (e) {}
  const rr = await discord(env, b, `/guilds/${env.HOME_GUILD_ID}/roles`);
  if (!rr.ok || !Array.isArray(rr.data)) return;
  const want = new Set(roles.map(x => x.toLowerCase()));
  const ids = new Set(rr.data.filter(r => want.has(String(r.name).toLowerCase())).map(r => r.id));
  const mem = await discord(env, b, `/guilds/${env.HOME_GUILD_ID}/members?limit=1000`);
  if (!mem.ok || !Array.isArray(mem.data)) return;
  const people = mem.data.filter(m => m.user && !m.user.bot && (m.roles || []).some(r => ids.has(r)))
    .map(m => ({ names: [m.nick, m.user.global_name, m.user.username].filter(Boolean) }));
  await D.prepare("INSERT INTO bot_state (k, v) VALUES ('deans', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(JSON.stringify({ at: now, people })).run();
}

/* A bank question ready to ask: { question_id, topic, kind, question, spec, choices, note, seconds } (null if it can't be asked now). */
export function prepare(q, deans) {
  let a; try { a = JSON.parse(q.answers); } catch (e) { return null; }
  const base = { question_id: q.id, card_id: null, topic: topicOf(q.source), kind: q.kind, question: q.question, note: q.source ? "Source: " + q.source : "", seconds: q.seconds, img: "" };
  if (q.kind === "deans") {
    if (!deans || !deans.people || !deans.people.length) return null;
    return { ...base, spec: { people: deans.people, items: deans.people.map(p => p.names) } };
  }
  if (q.kind === "choice") {
    const opts = [...(a.ok || []), ...(a.wrong || [])];
    const tf = opts.length === 2 && opts.every(x => /^(true|false)$/i.test(x));
    return { ...base, spec: a, choices: tf ? opts.sort((x, y) => /^true$/i.test(x) ? -1 : /^true$/i.test(y) ? 1 : 0) : shuffle(opts.slice()) };
  }
  return { ...base, spec: a };
}
export function priceCards(cards) {
  return cards ? cards.list.filter(c => (c.conf === "g" || c.conf === "f") && c.typ > 0 && !PACKS.test(c.set || "") && !PACKS.test(c.name || "")) : [];
}
export function priceQuestion(c) {
  return { question_id: null, card_id: c.id, topic: "price", kind: "price",
    question: `What's the fair price of **${c.name}** (${[c.rarity, c.set].filter(Boolean).join(", ")}, template #${c.id})? Answer in WAX.`,
    spec: { value: c.typ, id: c.id, name: c.name }, note: PRICE_NOTE, img: imgUrl(c.img) || "" };
}

/* A whole solo game for one player. */
export async function pickGame(D, { discordId, count, mix, cards, now }) {
  const want = split(mix, count), deans = await deansCache(D), out = [];
  const seenQ = "SELECT rq.question_id FROM quiz_run_q rq JOIN quiz_runs r ON r.id = rq.run_id WHERE r.discord_id = ? AND rq.question_id IS NOT NULL";
  let short = 0;
  for (const topic of ["hemp", "bongsley"]) {
    const n = want[topic] || 0;
    if (!n) continue;
    let rows = (await D.prepare(`SELECT * FROM quiz_questions WHERE scope = 'bongsley' AND active = 1 AND ${TOPIC_SQL} = ? AND id NOT IN (${seenQ}) ORDER BY RANDOM() LIMIT ?`)
      .bind(topic, discordId, n + 3).all()).results || [];
    let got = rows.map(q => prepare(q, deans)).filter(Boolean).slice(0, n);
    if (got.length < n) {   // seen them all: any of the group (not already picked)
      const taken = got.map(q => q.question_id);
      rows = (await D.prepare(`SELECT * FROM quiz_questions WHERE scope = 'bongsley' AND active = 1 AND ${TOPIC_SQL} = ? AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY RANDOM() LIMIT ?`)
        .bind(topic, JSON.stringify(taken), n + 3).all()).results || [];
      got = got.concat(rows.map(q => prepare(q, deans)).filter(Boolean)).slice(0, n);
    }
    short += n - got.length;
    out.push(...got);
  }
  // price questions (and any shortfall): cards the player hasn't had in the last 60 days first
  let np = (want.price || 0) + short;
  const pool = priceCards(cards);
  if (np && pool.length) {
    const recent = new Set(((await D.prepare("SELECT rq.card_id FROM quiz_run_q rq JOIN quiz_runs r ON r.id = rq.run_id WHERE r.discord_id = ? AND rq.card_id IS NOT NULL AND r.started_at > ?")
      .bind(discordId, now - 60 * 86400e3).all()).results || []).map(x => x.card_id));
    const fresh = shuffle(pool.filter(c => !recent.has(c.id))), rest = shuffle(pool.filter(c => recent.has(c.id)));
    for (const c of fresh.concat(rest).slice(0, np)) out.push(priceQuestion(c));
    np = Math.max(0, np - pool.length);
  }
  // no price data (or not enough): fill with any bank question
  if (out.length < count) {
    const taken = out.map(q => q.question_id).filter(Boolean);
    const rows = (await D.prepare("SELECT * FROM quiz_questions WHERE scope = 'bongsley' AND active = 1 AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY RANDOM() LIMIT ?")
      .bind(JSON.stringify(taken), count - out.length + 3).all()).results || [];
    out.push(...rows.map(q => prepare(q, deans)).filter(Boolean).slice(0, count - out.length));
  }
  return shuffle(out).slice(0, count);
}

/* One question for a live event: a group chosen by the mix, not used earlier in the event. */
export async function pickLive(D, { mix, cards, used, usedCards }) {
  const deans = await deansCache(D);
  const weights = TOPICS.map(k => [k, mix[k] || 0]).filter(x => x[1] > 0);
  let total = weights.reduce((n, x) => n + x[1], 0), r = Math.random() * total, topic = "hemp";
  for (const [k, w] of weights) { if ((r -= w) < 0) { topic = k; break; } }
  const order = [topic, ...TOPICS.filter(t => t !== topic)];
  for (const t of order) {
    if (t === "price") {
      const pool = priceCards(cards).filter(c => !usedCards.has(c.id));
      if (pool.length) return priceQuestion(pool[Math.floor(Math.random() * pool.length)]);
      continue;
    }
    const rows = (await D.prepare(`SELECT * FROM quiz_questions WHERE scope = 'bongsley' AND active = 1 AND ${TOPIC_SQL} = ? AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY COALESCE(used_at, 0), RANDOM() LIMIT 8`)
      .bind(t, JSON.stringify([...used])).all()).results || [];
    for (const q of shuffle(rows)) { const p = prepare(q, deans); if (p) return p; }
  }
  return null;
}
