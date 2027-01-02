/* The Bongsley pop quiz question bank, managed on the site's Quiz Questions page. Only the Institute's admin (the owner of
   The Bongsley Institute's Discord server, which the bot remembers as bot_state 'admin_id') can see or change it.
   Questions are kept in the database, not in a public file, so the answers aren't published anywhere. */
import { db } from "../../shared/schema.mjs";
import { parseBank, bankText } from "../../shared/quizbank.mjs";
import { week } from "../../shared/quiztime.mjs";

const MAX = 2000;
export async function isQuizAdmin(env, id) {
  const D = await db(env);
  const r = await D.prepare("SELECT v FROM bot_state WHERE k = 'admin_id'").first();
  return !!(r && r.v && r.v === id);
}
async function adminOnly(req, env, h, get) {
  const g = get ? await h.signedIn(req, env) : await h.guard(req, env);
  if (g.res) return g;
  if (!(await isQuizAdmin(env, g.s.id))) return { res: h.json(req, { ok: false, error: "Only The Bongsley Institute's admin can manage quiz questions." }, 403) };
  return g;
}
async function list(D) {
  const r = await D.prepare("SELECT id, kind, question, answers, source, seconds, active, uses, used_at FROM quiz_questions WHERE scope = 'bongsley' ORDER BY id").all();
  return (r.results || []).map(q => ({ ...q, answers: JSON.parse(q.answers), active: !!q.active }));
}
const view = async D => { const qs = await list(D); return { ok: true, questions: qs, text: bankText(qs) }; };
const insertMany = (D, rows, now, by) => D.prepare(`INSERT INTO quiz_questions (scope, kind, question, answers, source, seconds, active, created_by, created_at)
    SELECT 'bongsley', json_extract(value, '$.kind'), json_extract(value, '$.question'), json(json_extract(value, '$.answers')), json_extract(value, '$.source'),
      json_extract(value, '$.seconds'), 1, ?, ? FROM json_each(?)`).bind(by, now, JSON.stringify(rows.map(r => ({ ...r, answers: JSON.stringify(r.answers) }))));

export async function getBank(req, env, h) {
  const g = await adminOnly(req, env, h, true); if (g.res) return g.res;
  return h.json(req, await view(await db(env)));
}
// { text, replace: true|false } — replace swaps the whole bank; otherwise the questions are added
export async function importBank(req, env, h) {
  const g = await adminOnly(req, env, h); if (g.res) return g.res;
  const b = await h.body(req);
  if (!b || typeof b.text !== "string" || b.text.length > 400000) return h.json(req, { ok: false, error: "Paste or choose a question file first." }, 400);
  const { questions, errors } = parseBank(b.text);
  if (errors.length) return h.json(req, { ok: false, error: "Nothing was saved. Please fix these first:", errors: errors.slice(0, 30) }, 400);
  if (!questions.length) return h.json(req, { ok: false, error: "No questions found in that file." }, 400);
  const D = await db(env), now = Date.now();
  const have = await D.prepare("SELECT COUNT(*) AS n FROM quiz_questions WHERE scope = 'bongsley'").first();
  if ((b.replace ? 0 : have.n) + questions.length > MAX) return h.json(req, { ok: false, error: `The bank holds up to ${MAX} questions.` }, 400);
  const steps = [];
  if (b.replace === true) steps.push(D.prepare("DELETE FROM quiz_questions WHERE scope = 'bongsley'"));
  steps.push(insertMany(D, questions, now, g.s.id));
  await D.batch(steps);
  return h.json(req, { ...(await view(D)), added: questions.length });
}
// one question, written in the file format: { id?, text }
export async function saveQuestion(req, env, h) {
  const g = await adminOnly(req, env, h); if (g.res) return g.res;
  const b = await h.body(req);
  const { questions, errors } = parseBank(b && b.text);
  if (errors.length || questions.length !== 1) return h.json(req, { ok: false, error: errors[0] || "Write exactly one question (starting with Question:)." }, 400);
  const q = questions[0], D = await db(env);
  if (b.id) {
    await D.prepare("UPDATE quiz_questions SET kind = ?, question = ?, answers = ?, source = ?, seconds = ? WHERE id = ? AND scope = 'bongsley'")
      .bind(q.kind, q.question, JSON.stringify(q.answers), q.source, q.seconds, Number(b.id)).run();
  } else await insertMany(D, [q], Date.now(), g.s.id).run();
  return h.json(req, await view(D));
}
const ids = x => Array.isArray(x) && x.length && x.length <= MAX && x.every(n => Number.isInteger(Number(n)) && Number(n) > 0) ? JSON.stringify(x.map(Number)) : null;
export async function setActive(req, env, h) {
  const g = await adminOnly(req, env, h); if (g.res) return g.res;
  const b = await h.body(req), list = b && ids(b.ids);
  if (!list || typeof b.active !== "boolean") return h.json(req, { ok: false, error: "Pick some questions." }, 400);
  const D = await db(env);
  await D.prepare("UPDATE quiz_questions SET active = ? WHERE scope = 'bongsley' AND id IN (SELECT value FROM json_each(?))").bind(b.active ? 1 : 0, list).run();
  return h.json(req, await view(D));
}
export async function deleteQuestions(req, env, h) {
  const g = await adminOnly(req, env, h); if (g.res) return g.res;
  const b = await h.body(req), list = b && ids(b.ids);
  if (!list) return h.json(req, { ok: false, error: "Pick some questions." }, 400);
  const D = await db(env);
  await D.prepare("DELETE FROM quiz_questions WHERE scope = 'bongsley' AND id IN (SELECT value FROM json_each(?))").bind(list).run();
  return h.json(req, await view(D));
}

/* ---------- each week's prizes and style (the site's Quiz Prizes page) ---------- */
// The NFTs are read from the prize wallet by the page itself; saving checks each one is really in the prize wallet and
// isn't already promised to another week or a winner.
const AA = ["https://wax.api.atomicassets.io", "https://wax-atomic-api.eosphere.io", "https://wax-atomic.alcor.exchange"];
const ACTIVE = ["picked", "check", "review", "approved", "skip", "awaiting_wallet", "ready", "sending"];
const STYLES = ["normal", "open", "lightning"];
const prizeAccount = env => env.PRIZE_ACCOUNT || "marklarprize";
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
function upcoming(now) {
  const out = [week(now)];
  while (out.length < 6) out.push(week(out[out.length - 1].end + 1000));
  return out;
}
async function promised(D, now, exceptWeek) {
  const out = new Map(), cur = week(now), lastKey = week(cur.start - 1000).key;
  // this week's and later weeks' prizes, and last week's until its results are worked out
  const lastAward = await D.prepare("SELECT status, results FROM quiz_awards WHERE award = ?").bind("week:" + lastKey).first();
  const lastOpen = !lastAward || !lastAward.results || ACTIVE.includes(lastAward.status);
  for (const w of (await D.prepare("SELECT week, prizes FROM quiz_weeks WHERE week >= ?").bind(lastKey).all()).results || [])
    if (w.week !== exceptWeek && (w.week !== lastKey || lastOpen)) for (const p of J(w.prizes, [])) out.set(String(p.id), "the week of " + w.week);
  for (const a of (await D.prepare("SELECT award, prize_asset FROM quiz_awards WHERE status IN (SELECT value FROM json_each(?)) AND prize_asset != ''").bind(JSON.stringify(ACTIVE)).all()).results || [])
    if (!a.prize_asset.startsWith("THC:")) for (const id of a.prize_asset.split(",")) out.set(id, "a winner (" + a.award + ")");
  return out;
}
export async function getWeeks(req, env, h) {
  const g = await adminOnly(req, env, h, true); if (g.res) return g.res;
  const D = await db(env), now = Date.now(), list = upcoming(now);
  const rows = (await D.prepare("SELECT * FROM quiz_weeks WHERE week IN (SELECT value FROM json_each(?))").bind(JSON.stringify(list.map(w => w.key))).all()).results || [];
  const weeks = list.map(w => { const r = rows.find(x => x.week === w.key) || {}; return { key: w.key, start: w.start, end: w.end, style: r.style || "normal", seconds: r.seconds || null, pause: r.pause == null ? null : r.pause, prizes: J(r.prizes, []), source: r.source || "" }; });
  const taken = [...(await promised(D, now, null))].map(([id, to]) => ({ id, to }));
  return h.json(req, { ok: true, account: prizeAccount(env), weeks, promised: taken });
}
async function assetInfo(id) {
  for (const host of AA) {
    try { const r = await fetch(`${host}/atomicassets/v1/assets/${id}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) }); if (r.ok) { const j = await r.json(); if (j && j.data) return j.data; } if (r.status === 404 || r.status === 416) return null; } catch (e) {}
  }
  throw new Error("The WAX NFT servers didn't answer. Please try again.");
}
// { week, prizes: ["asset id", ...], style?, seconds?, pause? }
export async function saveWeek(req, env, h) {
  const g = await adminOnly(req, env, h); if (g.res) return g.res;
  const b = await h.body(req), now = Date.now();
  const wk = b && upcoming(now).find(w => w.key === b.week);
  if (!wk) return h.json(req, { ok: false, error: "Pick this week or one of the next few." }, 400);
  const ids = Array.isArray(b.prizes) ? [...new Set(b.prizes.map(String))] : [];
  if (ids.length > 10 || !ids.every(x => /^\d{1,20}$/.test(x))) return h.json(req, { ok: false, error: "Up to 10 NFTs per week." }, 400);
  if (b.style != null && !STYLES.includes(b.style)) return h.json(req, { ok: false, error: "Unknown week style." }, 400);
  const num = (v, lo, hi) => v == null || v === "" ? null : Number.isInteger(Number(v)) && Number(v) >= lo && Number(v) <= hi ? Number(v) : NaN;
  const seconds = num(b.seconds, 5, 300), pause = num(b.pause, 3, 25);
  if (Number.isNaN(seconds) || Number.isNaN(pause)) return h.json(req, { ok: false, error: "Seconds to answer: 5 to 300. Pause: 3 to 25." }, 400);
  const D = await db(env), taken = await promised(D, now, wk.key), prizes = [];
  for (const id of ids) {
    if (taken.has(id)) return h.json(req, { ok: false, error: `NFT #${id} is already promised to ${taken.get(id)}.` }, 400);
    let a; try { a = await assetInfo(id); } catch (e) { return h.json(req, { ok: false, error: e.message }, 502); }
    if (!a || a.owner !== prizeAccount(env)) return h.json(req, { ok: false, error: `NFT #${id} isn't in ${prizeAccount(env)}.` }, 400);
    prizes.push({ id, tpl: a.template ? Number(a.template.template_id) : null, name: String(a.name || (a.data && a.data.name) || "NFT #" + id).slice(0, 80) });
  }
  const old = await D.prepare("SELECT style, seconds, pause FROM quiz_weeks WHERE week = ?").bind(wk.key).first();
  await D.prepare(`INSERT INTO quiz_weeks (week, style, seconds, pause, prizes, source, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', ?)
      ON CONFLICT (week) DO UPDATE SET style = excluded.style, seconds = excluded.seconds, pause = excluded.pause, prizes = excluded.prizes, source = 'admin', updated_at = excluded.updated_at`)
    .bind(wk.key, b.style || (old && old.style) || "normal", b.style != null ? seconds : old ? old.seconds : null, b.style != null ? pause : old ? old.pause : null, JSON.stringify(prizes), now).run();
  return getWeeks(new Request(req.url, { headers: req.headers }), env, h);
}
