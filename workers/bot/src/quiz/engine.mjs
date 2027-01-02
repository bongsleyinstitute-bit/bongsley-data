/* Quiz events: questions posted in a server's quiz channel for everyone there at once (started with /quizevent by the
   server's owner or its quiz host role, only in that server). Everyone answers the same questions; the first right answer
   gets 2 points and other right answers 1; the 3 closest price guesses get 3, 2 and 1. Events have their own scoreboard.

   Timing: Cloudflare runs the bot once a minute. Each run looks at what's due in the next minute (a question to post, answers
   to reveal, or a solo game's "time's up") and waits until that exact second. Every step is "claimed" in the database
   first, so two runs can never post or reveal the same thing twice. */
import { db } from "../../../shared/schema.mjs";
import { answerText } from "../../../shared/quizbank.mjs";
import { discord, button, row, OutOfCalls, RateLimited } from "../discord.mjs";
import { loadCards, fmtW } from "../cards.mjs";
import { week } from "./time.mjs";
import { getSettings } from "./settings.mjs";
import { pickLive, refreshDeans } from "./pick.mjs";
import { scoreLive } from "./score.mjs";
import { soloDue, soloStep, soloCallsSoon } from "./solo.mjs";

const changed = r => !!(r && r.meta && r.meta.changes);
const LETTERS = ["A", "B", "C", "D", "E"];

/* Make an event and its rounds. servers: [{ g: guild id, c: channel id }] (always just the server that started it). */
export async function createSession(D, { title = "", servers, count, seconds, gap, startsAt, prize = 0, by = "" }, now) {
  const r = await D.prepare(`INSERT INTO quiz_sessions (scope, kind, title, servers, count, seconds, gap, starts_at, status, prize, created_by, created_at)
      VALUES ('event', 'event', ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?) RETURNING id`)
    .bind(title, JSON.stringify(servers), count, seconds, gap, startsAt, prize ? 1 : 0, by, now).first();
  const id = r.id, scope = "event:" + id;
  await D.prepare("UPDATE quiz_sessions SET scope = ? WHERE id = ?").bind(scope, id).run();
  const rounds = []; for (let i = 0; i < count; i++) { const o = startsAt + i * (seconds + gap) * 1000; rounds.push([i, o, o + seconds * 1000, week(o).key]); }
  await D.prepare(`INSERT INTO quiz_rounds (session_id, pos, scope, opens_at, closes_at, week)
      SELECT ?, json_extract(value, '$[0]'), ?, json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?)`)
    .bind(id, scope, JSON.stringify(rounds)).run();
  return { id, scope, endsAt: startsAt + (count * (seconds + gap) - gap) * 1000 };
}

/* ---------- posting a question ---------- */
let cardsCache = null;

const HINTS = { text: "First right answer +2 · other right answers +1", number: "First right answer +2 · other right answers +1", date: "First right answer +2 · other right answers +1",
  choice: "Pick one · first right answer +2 · other right answers +1",
  list: "Name as many as you can, any order · 1 point each, +1 for all of them", deans: "Name as many as you can · 1 point each, +1 for all of them", price: "Closest 3 guesses score 3, 2 and 1 points" };
export function questionMessage(round, session) {
  const head = session.title || "Bongsley quiz event";
  let spec = {}; try { spec = typeof round.answer === "string" ? JSON.parse(round.answer) : round.answer || {}; } catch (e) {}
  const choices = round.kind === "choice" ? spec.choices || [] : [];
  const desc = round.question + (choices.length ? "\n\n" + choices.map((c, n) => `**${LETTERS[n]}.** ${c}`).join("\n") : "") + `\n\nAnswers close <t:${Math.floor(round.closes_at / 1000)}:R>.`;
  const embed = { title: `🧠 ${head} · question ${round.pos + 1} of ${session.count}`, description: desc.slice(0, 4000),
    color: 0x9b6bff, footer: { text: HINTS[round.kind] + " · event scoreboard" + (session.prize_name ? " · prize: " + session.prize_name : "") } };
  if (round.img) embed.thumbnail = { url: round.img };
  return {
    embeds: [embed],
    components: [choices.length ? row(...choices.map((c, n) => button(`${LETTERS[n]}. ${c}`.slice(0, 80), `qca:${round.id}:${n}`, 2))) : row(button("Answer", "qa:" + round.id, 1))],
    allowed_mentions: { parse: [] }
  };
}
function serversFor(session) {
  let list; try { list = JSON.parse(session.servers); } catch (e) { list = []; }
  return Array.isArray(list) ? list : [];       // events only ever run in the server that started them
}

async function openRound(env, D, b, round, now) {
  const claim = await D.prepare("UPDATE quiz_rounds SET opened = 1 WHERE id = ? AND opened = 0").bind(round.id).run();
  if (!changed(claim)) return;
  const session = await D.prepare("SELECT * FROM quiz_sessions WHERE id = ?").bind(round.session_id).first();
  if (!session || session.status === "stopped") { await D.prepare("UPDATE quiz_rounds SET revealed = 1 WHERE id = ?").bind(round.id).run(); return; }
  const s = await getSettings(D);
  const prev = (await D.prepare("SELECT question_id, answer, kind FROM quiz_rounds WHERE session_id = ? AND opened = 1 AND id != ?").bind(round.session_id, round.id).all()).results || [];
  const used = new Set(prev.map(r => r.question_id).filter(Boolean)), usedCards = new Set(prev.filter(r => r.kind === "price").map(r => { try { return JSON.parse(r.answer).id; } catch (e) { return null; } }));
  if (!cardsCache) cardsCache = await loadCards(b);
  const q = await pickLive(D, { mix: s.mix, cards: cardsCache, used, usedCards });
  if (!q) { await D.prepare("UPDATE quiz_rounds SET revealed = 1, question = '(no question available)' WHERE id = ?").bind(round.id).run(); return; }
  const closes = round.closes_at, spec = q.choices ? { ...q.spec, choices: q.choices } : q.spec;
  await D.batch([
    D.prepare("UPDATE quiz_rounds SET question_id = ?, kind = ?, question = ?, answer = ?, note = ?, closes_at = ? WHERE id = ?").bind(q.question_id, q.kind, q.question, JSON.stringify(spec), q.note || "", closes, round.id),
    ...(q.question_id ? [D.prepare("UPDATE quiz_questions SET uses = uses + 1, used_at = ? WHERE id = ?").bind(now, q.question_id)] : []),
    D.prepare("UPDATE quiz_sessions SET status = 'running' WHERE id = ? AND status = 'planned'").bind(session.id)
  ]);
  const full = { ...round, ...q, answer: spec, closes_at: closes };
  const msg = questionMessage(full, session), posts = [];
  for (const sv of serversFor(session)) {
    try {
      const r = await discord(env, b, `/channels/${sv.c}/messages`, { method: "POST", body: msg });
      if (r.ok && r.data && r.data.id) posts.push([sv.g, sv.c, r.data.id]);
      else console.log("quiz post failed", sv.g, r.status);
    } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; }
  }
  if (posts.length) await D.prepare(`INSERT OR IGNORE INTO quiz_posts (round_id, guild_id, channel_id, message_id) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?)`)
    .bind(round.id, JSON.stringify(posts)).run();
}

/* ---------- revealing ---------- */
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
    title = `✅ Answer: ${round.kind === "choice" ? (spec.ok || [])[0] : answerText(round.kind, spec)}`;
    const right = result.answers.filter(a => a.right), wrong = result.answers.filter(a => !a.right);
    fields.push({ name: "First right answer", value: result.first ? `🥇 ${result.first.name} (+2)` : "Nobody got it." });
    if (right.length > 1) fields.push({ name: "Also right (+1)", value: clip(names(right.slice(1))) });
    if (wrong.length) fields.push({ name: "Wrong", value: clip(names(wrong)) });
  }
  if (!result.answers.length) fields.push({ name: "Answers", value: "Nobody answered this one." });
  const head = (session && session.title) || "Bongsley quiz event";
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
  const result = scoreLive(round.kind, spec, answers);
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
  const D = await db(env), start = now(), end = start + windowMs, report = { opened: 0, revealed: 0, skipped: 0, solo: 0 };
  cardsCache = null;
  // once: the first version's scheduled sessions (replaced by /popquiz) are stopped
  const v2 = await D.prepare("SELECT v FROM bot_state WHERE k = 'quiz_v2'").first();
  if (!v2) {
    await D.batch([
      D.prepare("UPDATE quiz_rounds SET opened = 1, revealed = 1 WHERE session_id IN (SELECT id FROM quiz_sessions WHERE kind = 'scheduled')"),
      D.prepare("UPDATE quiz_sessions SET status = 'stopped' WHERE kind = 'scheduled' AND status IN ('planned', 'running')"),
      D.prepare("INSERT INTO bot_state (k, v) VALUES ('quiz_v2', ?) ON CONFLICT (k) DO NOTHING").bind(String(start))
    ]);
  }
  try { await refreshDeans(env, D, b, start); } catch (e) { if (!(e instanceof OutOfCalls || e instanceof RateLimited)) console.log("deans", e && e.message); }
  for (let guard = 0; guard < 60; guard++) {
    const t = now();
    // missed questions (the bot was off): skip any that should have opened more than 30 seconds ago
    const missed = await D.prepare("UPDATE quiz_rounds SET opened = 1, revealed = 1, question = '(missed)' WHERE opened = 0 AND opens_at < ?").bind(t - 30000).run();
    if (changed(missed)) report.skipped += missed.meta.changes;
    const due = await D.prepare(`SELECT * FROM quiz_rounds WHERE (opened = 0 AND opens_at <= ?) OR (opened = 1 AND revealed IN (0, 2) AND closes_at <= ?)
        ORDER BY CASE WHEN opened = 1 THEN closes_at ELSE opens_at END LIMIT 1`).bind(end, end).first();
    const solo = await soloDue(D, end);
    if (!due && !solo) break;
    const roundAt = due ? (due.opened ? due.closes_at : due.opens_at) : Infinity;
    const when = Math.min(roundAt, solo ? solo.at : Infinity);
    if (when > now()) await sleep(when - now());
    if (b.left < 3) break;
    try {
      if (due && roundAt <= (solo ? solo.at : Infinity)) {
        if (!due.opened) { await openRound(env, D, b, due, now()); report.opened++; }
        else { await revealRound(env, D, b, due); report.revealed++; }
      } else {
        // the run may have changed while waiting (an answer came in): read it again
        const run = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(solo.run.id).first();
        if (run && run.state === solo.run.state && run.pos === solo.run.pos) { await soloStep(env, D, b, run, now()); report.solo++; }
      }
    } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; }
  }
  return report;
}

/* How many calls the quiz may need in the next minute (so listing alerts leave room). */
export async function quizNeedsCalls(env, now) {
  const D = await db(env);
  const r = await D.prepare("SELECT COUNT(*) AS n FROM quiz_rounds WHERE revealed IN (0, 2) AND ((opened = 0 AND opens_at <= ?) OR (opened = 1 AND closes_at <= ?))").bind(now + 60000, now + 60000).first();
  const solo = await soloCallsSoon(D, now);
  const n = ((r && r.n) || 0) * 2 + solo;
  return n ? Math.min(40, 4 + n) : 0;
}
