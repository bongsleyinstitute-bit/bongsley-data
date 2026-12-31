/* The pop quiz: scheduled sessions (5 questions every 6 hours by default, on the cross-server leaderboard) and events
   started by command (their own scoreboard, optional prize).

   Timing: Cloudflare runs the bot once a minute. Each run looks at what's due in the next minute (a question to post,
   or answers to reveal) and waits until that exact second, so 90-second questions and 20-second pauses keep time.
   Every step is "claimed" in the database first, so two runs can never post or reveal the same thing twice. */
import { db } from "../../../shared/schema.mjs";
import { answerText } from "../../../shared/quizbank.mjs";
import { discord, button, row, dm, SITE, OutOfCalls, RateLimited } from "../discord.mjs";
import { loadCards, fmtW } from "../cards.mjs";
import { week, et, fromEt, shiftDay } from "./time.mjs";
import { checkText, checkList, checkDate, parseNumber, checkNames } from "./answers.mjs";

export const DEFAULTS = { paused: false, every: 6, firstHour: 0, count: 5, seconds: 90, gap: 20, priceShare: 0.25 };
const PRICE_NOTE = "Prices are based on the Bongsley Price Board's fair price, worked out daily from past sales.";
const getState = async (D, k) => { const r = await D.prepare("SELECT v FROM bot_state WHERE k = ?").bind(k).first(); return r ? r.v : null; };
const setState = (D, k, v) => D.prepare("INSERT INTO bot_state (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(k, String(v));
const changed = r => !!(r && r.meta && r.meta.changes);

export async function getSettings(D) {
  let s = {}; try { s = JSON.parse((await getState(D, "quiz_settings")) || "{}"); } catch (e) {}
  return { ...DEFAULTS, ...s };
}
export async function saveSettings(D, s) {
  await setState(D, "quiz_settings", JSON.stringify(s)).run();
  await D.prepare("DELETE FROM bot_state WHERE k = 'quiz_next'").run();     // work out the next session again
}

/* The Institute's admin: the owner of The Bongsley Institute's server (remembered once found). */
export async function adminId(env, D, b) {
  const known = await getState(D, "admin_id");
  if (known) return known;
  if (!env.HOME_GUILD_ID || !b) return null;
  const r = await discord(env, b, `/guilds/${env.HOME_GUILD_ID}`);
  if (!r.ok || !r.data || !r.data.owner_id) return null;
  await setState(D, "admin_id", r.data.owner_id).run();
  return r.data.owner_id;
}

/* ---------- scheduled sessions ---------- */
/* The next scheduled start after `after`: every `every` hours from `firstHour` (Eastern), each day. */
export function nextSessionTime(s, after) {
  const hours = []; for (let h = s.firstHour % s.every; h < 24; h += s.every) hours.push(h);
  for (let d = 0; d < 3; d++) {
    const [y, m, dd] = shiftDay(after, d);
    for (const h of hours) { const t = fromEt(y, m, dd, h, 0); if (t > after) return t; }
  }
  return null;
}
/* Make a session and its rounds. servers: "global" or [{ g: guild id, c: channel id }]. */
export async function createSession(D, { scope, kind, title = "", servers, count, seconds, gap, startsAt, prize = 0, by = "" }, now) {
  const r = await D.prepare(`INSERT INTO quiz_sessions (scope, kind, title, servers, count, seconds, gap, starts_at, status, prize, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?) RETURNING id`)
    .bind(scope, kind, title, JSON.stringify(servers), count, seconds, gap, startsAt, prize ? 1 : 0, by, now).first();
  const id = r.id, realScope = scope === "event" ? "event:" + id : scope;
  if (realScope !== scope) await D.prepare("UPDATE quiz_sessions SET scope = ? WHERE id = ?").bind(realScope, id).run();
  const rounds = []; for (let i = 0; i < count; i++) { const o = startsAt + i * (seconds + gap) * 1000; rounds.push([i, o, o + seconds * 1000, week(o).key]); }
  await D.prepare(`INSERT INTO quiz_rounds (session_id, pos, scope, opens_at, closes_at, week)
      SELECT ?, json_extract(value, '$[0]'), ?, json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?)`)
    .bind(id, realScope, JSON.stringify(rounds)).run();
  return { id, scope: realScope, endsAt: startsAt + (count * (seconds + gap) - gap) * 1000 };
}
/* Plan the next scheduled session about a minute before it starts. */
async function planScheduled(D, now) {
  const s = await getSettings(D);
  if (s.paused) return;
  let next = Number(await getState(D, "quiz_next")) || 0;
  if (!next || next < now - 5 * 60000) { next = nextSessionTime(s, now - 60000); await setState(D, "quiz_next", next).run(); }
  if (!next || next - now > 90000) return;
  // claim it (only one run creates it)
  const after = nextSessionTime(s, next);
  const claim = await D.prepare("UPDATE bot_state SET v = ? WHERE k = 'quiz_next' AND v = ?").bind(String(after), String(next)).run();
  if (!changed(claim)) return;
  await createSession(D, { scope: "bongsley", kind: "scheduled", servers: "global", count: s.count, seconds: s.seconds, gap: s.gap, startsAt: next }, now);
}

/* ---------- choosing and posting a question ---------- */
const PACKS = /pack|whitelist/i;
async function pickQuestion(env, D, b, round, s, used) {
  const wantPrice = Math.random() < s.priceShare;
  if (!wantPrice) {
    const rows = (await D.prepare(`SELECT * FROM quiz_questions WHERE scope = 'bongsley' AND active = 1 ORDER BY COALESCE(used_at, 0), RANDOM() LIMIT 12`).all()).results || [];
    for (const q of rows.filter(q => !used.has(q.id)).sort(() => Math.random() - 0.5)) {
      const snap = await snapshot(env, D, b, q);
      if (snap) return snap;
    }
  }
  return priceQuestion(b) || null;
}
async function snapshot(env, D, b, q) {
  let a; try { a = JSON.parse(q.answers); } catch (e) { return null; }
  const base = { question_id: q.id, kind: q.kind, question: q.question, note: q.source ? "Source: " + q.source : "", seconds: q.seconds };
  if (q.kind !== "deans") return { ...base, answer: a };
  // the current Deans: everyone in The Bongsley Institute's server with one of these roles
  if (!env.HOME_GUILD_ID || b.left < 6) return null;
  const roles = await discord(env, b, `/guilds/${env.HOME_GUILD_ID}/roles`);
  if (!roles.ok) return null;
  const want = new Set((a.roles || []).map(x => x.toLowerCase()));
  const ids = new Set(roles.data.filter(r => want.has(String(r.name).toLowerCase())).map(r => r.id));
  const mem = await discord(env, b, `/guilds/${env.HOME_GUILD_ID}/members?limit=1000`);
  if (!mem.ok || !Array.isArray(mem.data)) return null;
  const people = mem.data.filter(m => m.user && !m.user.bot && (m.roles || []).some(r => ids.has(r)))
    .map(m => ({ names: [m.nick, m.user.global_name, m.user.username].filter(Boolean) }));
  if (!people.length) return null;
  return { ...base, answer: { people, items: people.map(p => p.names) } };
}
let cardsCache = null;
function priceQuestion() {
  const list = cardsCache && cardsCache.list.filter(c => (c.conf === "g" || c.conf === "f") && c.typ > 0 && !PACKS.test(c.set || "") && !PACKS.test(c.name || ""));
  if (!list || !list.length) return null;
  const c = list[Math.floor(Math.random() * list.length)];
  return { question_id: null, kind: "price", question: `What's the fair price of **${c.name}** (${[c.rarity, c.set].filter(Boolean).join(", ")}, template #${c.id})? Answer in WAX.`,
    answer: { value: c.typ, id: c.id, name: c.name }, note: PRICE_NOTE };
}

const HINTS = { text: "First right answer +2 · other right answers +1", number: "First right answer +2 · other right answers +1", date: "First right answer +2 · other right answers +1",
  list: "Name as many as you can, any order · 1 point each, +1 for all of them", deans: "Name as many as you can · 1 point each, +1 for all of them", price: "Closest 3 guesses score 3, 2 and 1 points" };
export function questionMessage(round, session) {
  const head = session.kind === "event" ? (session.title || "Bongsley quiz event") : "Bongsley pop quiz";
  return {
    embeds: [{ title: `🧠 ${head} · question ${round.pos + 1} of ${session.count}`, description: `${round.question}\n\nAnswers close <t:${Math.floor(round.closes_at / 1000)}:R>.`,
      color: 0x9b6bff, footer: { text: HINTS[round.kind] + (session.kind === "event" ? " · event scoreboard" : " · counts on the weekly leaderboard") + (session.prize_name ? " · prize: " + session.prize_name : "") } }],
    components: [row(button("Answer", "qa:" + round.id, 1))],
    allowed_mentions: { parse: [] }
  };
}
async function serversFor(D, session) {
  let list; try { list = JSON.parse(session.servers); } catch (e) { list = []; }
  if (list === "global") return ((await D.prepare("SELECT guild_id AS g, channel_id AS c FROM quiz_servers WHERE global = 1 AND paused = 0").all()).results || []);
  return Array.isArray(list) ? list : [];
}

async function openRound(env, D, b, round, now) {
  const claim = await D.prepare("UPDATE quiz_rounds SET opened = 1 WHERE id = ? AND opened = 0").bind(round.id).run();
  if (!changed(claim)) return;
  const session = await D.prepare("SELECT * FROM quiz_sessions WHERE id = ?").bind(round.session_id).first();
  if (!session || session.status === "stopped") { await D.prepare("UPDATE quiz_rounds SET revealed = 1 WHERE id = ?").bind(round.id).run(); return; }
  const s = await getSettings(D);
  if (session.kind === "scheduled" && s.paused) { await D.prepare("UPDATE quiz_rounds SET revealed = 1 WHERE id = ?").bind(round.id).run(); return; }
  const used = new Set(((await D.prepare("SELECT question_id FROM quiz_rounds WHERE session_id = ? AND question_id IS NOT NULL").bind(round.session_id).all()).results || []).map(r => r.question_id));
  if (!cardsCache) cardsCache = await loadCards(b);
  const q = await pickQuestion(env, D, b, round, s, used);
  if (!q) { await D.prepare("UPDATE quiz_rounds SET revealed = 1, question = '(no question available)' WHERE id = ?").bind(round.id).run(); return; }
  // a question with its own time limit keeps it (only when it fits before the next question)
  let closes = round.closes_at;
  if (q.seconds && session.kind === "scheduled") closes = Math.max(round.closes_at, Math.min(round.opens_at + q.seconds * 1000, round.opens_at + (session.seconds + session.gap) * 1000 - 15000));
  await D.batch([
    D.prepare("UPDATE quiz_rounds SET question_id = ?, kind = ?, question = ?, answer = ?, note = ?, closes_at = ? WHERE id = ?").bind(q.question_id, q.kind, q.question, JSON.stringify(q.answer), q.note || "", closes, round.id),
    ...(q.question_id ? [D.prepare("UPDATE quiz_questions SET uses = uses + 1, used_at = ? WHERE id = ?").bind(now, q.question_id)] : []),
    D.prepare("UPDATE quiz_sessions SET status = 'running' WHERE id = ? AND status = 'planned'").bind(session.id)
  ]);
  const full = { ...round, ...q, closes_at: closes };
  const msg = questionMessage(full, session), posts = [];
  for (const sv of await serversFor(D, session)) {
    try {
      const r = await discord(env, b, `/channels/${sv.c}/messages`, { method: "POST", body: msg });
      if (r.ok && r.data && r.data.id) posts.push([sv.g, sv.c, r.data.id]);
      else console.log("quiz post failed", sv.g, r.status);
    } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; }
  }
  if (posts.length) await D.prepare(`INSERT OR IGNORE INTO quiz_posts (round_id, guild_id, channel_id, message_id) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?)`)
    .bind(round.id, JSON.stringify(posts)).run();
}

/* ---------- scoring ---------- */
/* answers: [{ discord_id, answer, at }] (any order). Returns them with points and right, plus what the reveal shows. */
export function score(kind, spec, answers) {
  const list = answers.slice().sort((a, b) => a.at - b.at);
  if (kind === "price") {
    const guesses = list.map(a => ({ ...a, guess: parseNumber(a.answer) }));
    const ranked = guesses.filter(g => g.guess != null).sort((a, b) => Math.abs(a.guess - spec.value) - Math.abs(b.guess - spec.value) || a.at - b.at);
    const pts = [3, 2, 1];
    for (const g of guesses) { const i = ranked.indexOf(g); g.points = i >= 0 && i < 3 ? pts[i] : 0; g.right = g.points > 0 ? 1 : null; }
    return { answers: guesses, ranked };
  }
  if (kind === "list" || kind === "deans") {
    for (const a of list) { const r = kind === "deans" ? checkNames(a.answer, spec.people || []) : checkList(a.answer, spec); a.got = r.got; a.of = r.of; a.points = r.points; a.right = r.got > 0 ? 1 : 0; }
    return { answers: list };
  }
  const ok = a => kind === "date" ? checkDate(a.answer, spec) : checkText(a.answer, spec);
  let first = null;
  for (const a of list) {
    const r = ok(a);
    a.right = r ? 1 : 0;
    a.points = r ? (first ? 1 : 2) : 0;
    if (r && !first) first = a;
  }
  return { answers: list, first };
}

const names = (xs, max = 25) => xs.length ? xs.slice(0, max).map(a => a.name).join(", ") + (xs.length > max ? ` and ${xs.length - max} more` : "") : "";
const clip = s => s.length > 1000 ? s.slice(0, 990) + "…" : s;
export function revealMessage(round, session, result) {
  const spec = JSON.parse(round.answer || "{}"), fields = [];
  let title;
  if (round.kind === "price") {
    title = `💰 Fair price: ${fmtW(spec.value)}`;
    const r = result.ranked || [];
    fields.push({ name: "Closest guesses", value: r.length ? r.slice(0, 3).map((g, i) => `${["🥇", "🥈", "🥉"][i]} ${g.name}: ${fmtW(g.guess)} (+${g.points})`).join("\n") : "Nobody guessed." });
    if (r.length > 3) fields.push({ name: "Other guesses", value: clip(r.slice(3, 30).map(g => `${g.name}: ${fmtW(g.guess)}`).join(" · ")) });
  } else if (round.kind === "list" || round.kind === "deans") {
    title = `✅ Answer: ${round.kind === "deans" ? spec.people.map(p => p.names[0]).join(", ") : answerText("list", spec)}`;
    const got = result.answers.filter(a => a.got > 0).sort((a, b) => b.points - a.points || a.at - b.at);
    if (got.length) fields.push({ name: "Scores", value: clip(got.slice(0, 25).map(a => `${a.name}: ${a.got}/${a.of}${a.got === a.of ? " (all of them!)" : ""} (+${a.points})`).join("\n")) });
    const none = result.answers.filter(a => !a.got);
    if (none.length) fields.push({ name: "Didn't get any", value: clip(names(none)) });
  } else {
    title = `✅ Answer: ${answerText(round.kind, spec)}`;
    const right = result.answers.filter(a => a.right), wrong = result.answers.filter(a => !a.right);
    fields.push({ name: "First right answer", value: result.first ? `🥇 ${result.first.name} (+2)` : "Nobody got it." });
    if (right.length > 1) fields.push({ name: "Also right (+1)", value: clip(names(right.slice(1))) });
    if (wrong.length) fields.push({ name: "Wrong", value: clip(names(wrong)) });
  }
  if (!result.answers.length) fields.push({ name: "Answers", value: "Nobody answered this one." });
  const head = session.kind === "event" ? (session.title || "Bongsley quiz event") : "Bongsley pop quiz";
  return {
    embeds: [{ title: title.slice(0, 250), description: round.question, color: 0x7cf29a, fields,
      footer: { text: [`${head} · question ${round.pos + 1} of ${session.count}`, round.note].filter(Boolean).join(" · ").slice(0, 2000) } }],
    components: [row(button("Report this question", "qr:" + round.id, 2))],
    allowed_mentions: { parse: [] }
  };
}

async function revealRound(env, D, b, round) {
  // claim (2 = being revealed; a run that ran out of calls leaves it at 2 and the next run finishes the posts)
  if (round.revealed === 0) { const c = await D.prepare("UPDATE quiz_rounds SET revealed = 2 WHERE id = ? AND revealed = 0").bind(round.id).run(); if (!changed(c)) return; }
  const session = await D.prepare("SELECT * FROM quiz_sessions WHERE id = ?").bind(round.session_id).first();
  const answers = (await D.prepare("SELECT discord_id, name, answer, at, points FROM quiz_answers WHERE round_id = ?").bind(round.id).all()).results || [];
  let spec = {}; try { spec = JSON.parse(round.answer || "{}"); } catch (e) {}
  const result = score(round.kind, spec, answers);
  if (round.revealed === 0) {
    await D.prepare(`UPDATE quiz_answers SET points = (SELECT json_extract(value, '$.p') FROM json_each(?1) WHERE json_extract(value, '$.id') = quiz_answers.discord_id),
        right = (SELECT json_extract(value, '$.r') FROM json_each(?1) WHERE json_extract(value, '$.id') = quiz_answers.discord_id) WHERE round_id = ?2`)
      .bind(JSON.stringify(result.answers.map(a => ({ id: a.discord_id, p: a.points, r: a.right }))), round.id).run();
  }
  const msg = revealMessage(round, session, result);
  const posts = (await D.prepare("SELECT guild_id, channel_id, message_id FROM quiz_posts WHERE round_id = ? AND revealed = 0").bind(round.id).all()).results || [];
  const done = [];
  for (const p of posts) {
    try { const r = await discord(env, b, `/channels/${p.channel_id}/messages/${p.message_id}`, { method: "PATCH", body: msg }); if (r.ok || r.status === 404 || r.status === 403) done.push(p.guild_id); }
    catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; }
  }
  const all = done.length === posts.length;
  await D.batch([
    ...(done.length ? [D.prepare("UPDATE quiz_posts SET revealed = 1 WHERE round_id = ? AND guild_id IN (SELECT value FROM json_each(?))").bind(round.id, JSON.stringify(done))] : []),
    ...(all ? [D.prepare("UPDATE quiz_rounds SET revealed = 1 WHERE id = ?").bind(round.id)] : []),
    ...(all && session && round.pos === session.count - 1 ? [D.prepare("UPDATE quiz_sessions SET status = 'done' WHERE id = ? AND status != 'stopped'").bind(session.id)] : [])
  ]);
}

/* ---------- the once-a-minute run ---------- */
const realSleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)));
export async function runQuiz(env, b, { now = Date.now, sleep = realSleep, windowMs = 57000 } = {}) {
  const D = await db(env), start = now(), end = start + windowMs, report = { opened: 0, revealed: 0, skipped: 0 };
  cardsCache = null;
  await planScheduled(D, start);
  for (let guard = 0; guard < 40; guard++) {
    const t = now();
    // missed questions (the bot was off): skip any that should have opened more than 30 seconds ago
    const missed = await D.prepare("UPDATE quiz_rounds SET opened = 1, revealed = 1, question = '(missed)' WHERE opened = 0 AND opens_at < ?").bind(t - 30000).run();
    if (changed(missed)) report.skipped += missed.meta.changes;
    const due = (await D.prepare(`SELECT * FROM quiz_rounds WHERE (opened = 0 AND opens_at <= ?) OR (opened = 1 AND revealed IN (0, 2) AND closes_at <= ?)
        ORDER BY CASE WHEN opened = 1 THEN closes_at ELSE opens_at END LIMIT 1`).bind(end, end).all()).results || [];
    if (!due.length) break;
    const r = due[0], when = r.opened ? r.closes_at : r.opens_at;
    if (when > now()) await sleep(when - now());
    if (b.left < 3) break;
    try {
      if (!r.opened) { await openRound(env, D, b, r, now()); report.opened++; }
      else { await revealRound(env, D, b, r); report.revealed++; }
    } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; }
  }
  return report;
}

/* How many calls the quiz may need in the next minute (so listing alerts leave room). */
export async function quizNeedsCalls(env, now) {
  const D = await db(env);
  const r = await D.prepare("SELECT COUNT(*) AS n FROM quiz_rounds WHERE revealed IN (0, 2) AND ((opened = 0 AND opens_at <= ?) OR (opened = 1 AND closes_at <= ?))").bind(now + 60000, now + 60000).first();
  if (!r || !r.n) return 0;
  const sv = await D.prepare("SELECT COUNT(*) AS n FROM quiz_servers WHERE global = 1 AND paused = 0").first();
  return Math.min(40, 4 + r.n * Math.max(1, (sv && sv.n) || 1) + 2);
}
