/* The Bongsley pop quiz question bank, managed on the site's Quiz Questions page. Only the Institute's admin (the owner of
   The Bongsley Institute's Discord server, which the bot remembers as bot_state 'admin_id') can see or change it.
   Questions are kept in the database, not in a public file, so the answers aren't published anywhere. */
import { db } from "../../shared/schema.mjs";
import { parseBank, bankText } from "../../shared/quizbank.mjs";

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
