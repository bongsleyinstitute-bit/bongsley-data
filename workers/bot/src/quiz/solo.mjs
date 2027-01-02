/* Solo games: /popquiz. Only the server's owner (anyone with Manage Server) and the server's quiz player role (set with
   /quiz players) can play. Each player can play once per 6-hour window (12 AM, 6 AM, 12 PM, 6 PM Eastern by default):
   6 questions picked just for them, shown privately (only they can see it). Each question has 45 seconds by default, then the
   answer shows for 15 seconds and the next question appears by itself ("Next now" skips the wait).

   How it keeps time: answering shows the result straight away, and the bot shows the next question 15 seconds later. If
   nobody answers, the once-a-minute run shows "time's up" at the right second. Every step is claimed in the database first,
   so nothing can happen twice (a late answer and "time's up" can't both count). */
import { db } from "../../../shared/schema.mjs";
import { answerText } from "../../../shared/quizbank.mjs";
import { reply, update, button, row, discord, API, snowflakeTime, SITE, budget } from "../discord.mjs";
import { loadCards, fmtW } from "../cards.mjs";
import { getSettings, windowAt, weekStyle, adminId, DRAWS, counts, COUNTS_SQL, needed } from "./settings.mjs";
import { week, dayKey } from "./time.mjs";
import { pickGame } from "./pick.mjs";
import { scoreSolo, maxPoints } from "./score.mjs";

const GRACE = 1500;          // answers arriving up to 1.5 seconds late still count (the trip to Discord and back)
const TOKEN_LIFE = 14.5 * 60000;
const changed = r => !!(r && r.meta && r.meta.changes);
const userOf = i => (i.member && i.member.user) || i.user || {};
const nameOf = i => String((i.member && i.member.nick) || userOf(i).global_name || userOf(i).username || "someone").slice(0, 40);
const ts = (ms, f = "R") => `<t:${Math.floor(ms / 1000)}:${f}>`;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const secs = ms => (ms / 1000).toFixed(1).replace(/\.0$/, "") + "s";
const J = s => { try { return JSON.parse(s); } catch (e) { return null; } };

const HINT = { price: "Within 5% of the fair price: 3 points · 15%: 2 · 25%: 1", list: "1 point for each, +1 for naming them all", deans: "1 point for each, +1 for naming them all",
  choice: "1 point", text: "2 points", number: "2 points", date: "2 points" };
const LETTERS = ["A", "B", "C", "D", "E"];

/* ---------- what the player sees ---------- */
export function questionView(run, q) {
  const deadline = run.shown_at + run.seconds * 1000, choices = J(q.choices) || [];
  let desc = q.question;
  if (q.kind === "choice") desc += "\n\n" + choices.map((c, n) => `**${LETTERS[n]}.** ${c}`).join("\n");
  desc += `\n\n⏳ Time's up ${ts(deadline)}`;
  const embed = { title: `🧠 Question ${run.pos + 1} of ${run.count}${run.test ? " · practice" : ""}`, description: desc.slice(0, 4000), color: 0x9b6bff,
    footer: { text: [HINT[q.kind] || "", q.kind === "price" ? q.note : ""].filter(Boolean).join(" · ").slice(0, 2000) } };
  if (q.img) embed.thumbnail = { url: q.img };
  const components = q.kind === "choice"
    ? [row(...choices.map((c, n) => button(`${LETTERS[n]}. ${c}`.slice(0, 80), `qo:${run.id}:${run.pos}:${n}`, 2)))]
    : [row(button(q.kind === "price" ? "Answer (your guess in WAX)" : "Answer", `qx:${run.id}:${run.pos}`, 1))];
  return { embeds: [embed], components, allowed_mentions: { parse: [] } };
}
function rightAnswer(q) {
  const spec = J(q.spec) || {};
  if (q.kind === "price") return fmtW(spec.value);
  if (q.kind === "deans") return (spec.people || []).map(p => p.names[0]).join(", ");
  if (q.kind === "choice") return (spec.ok || [])[0] || "";
  return answerText(q.kind, spec);
}
const mark = q => q.answer == null ? "⬛" : q.points >= maxPoints(q.kind, J(q.spec) || {}) ? "✅" : q.points > 0 ? "🟨" : "❌";
function resultLines(run, q) {
  const spec = J(q.spec) || {}, max = maxPoints(q.kind, spec), out = [q.question.replace(/\*\*/g, "")];
  out.push(`**Answer:** ${rightAnswer(q)}`.slice(0, 1500));
  if (q.answer != null) out.push(`You said: “${q.answer.slice(0, 200)}” (${secs(q.took_ms || 0)})`);
  if (q.kind === "price" && q.answer != null) {
    const r = scoreSolo("price", spec, q.answer);
    if (r.off != null) out.push(`That's ${Math.round(r.off * 100)}% off the fair price.`);
  }
  if ((q.kind === "list" || q.kind === "deans") && q.answer != null) { const r = scoreSolo(q.kind, spec, q.answer); out.push(`You named ${r.got} of ${r.of}.`); }
  const title = q.answer == null ? "⏰ Time's up" : q.points >= max ? `✅ Right! +${q.points}` : q.points > 0 ? `🟨 Partly right: +${q.points}` : "❌ Not this time";
  return { title, lines: out };
}
export async function resultView(D, run, q, { final }) {
  const { title, lines } = resultLines(run, q);
  const embed = { title, description: lines.join("\n").slice(0, 3500), color: q.points > 0 ? 0x7cf29a : 0xff8a7a, fields: [] };
  if (!final) {
    embed.fields.push({ name: "Score", value: `${plural(run.points, "point")} after ${run.pos + 1} of ${run.count}` });
    embed.description += `\n\nNext question ${ts(run.next_at)}`;
    return { embeds: [embed], components: [row(button("Next now", `qn:${run.id}:${run.pos + 1}`, 1), button("Report this question", `qrs:${run.id}:${run.pos}`, 2))], allowed_mentions: { parse: [] } };
  }
  const qs = (await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? ORDER BY pos").bind(run.id).all()).results || [];
  const sum = [`${qs.map(mark).join(" ")}`, `**${plural(run.points, "point")}** · ${run.rights} of ${run.count} right · total time ${secs(run.time_ms)}`];
  if (!run.test && !counts(run.answered, run.count)) sum.push(`This game doesn't count toward your games, streak or the drawings: that needs answers to at least ${needed(run.count)} of the ${run.count} questions.`);
  if (!run.test) sum.push(...(await playerLines(D, run.discord_id, run.started_at)));
  else sum.push("Practice game: it doesn't count anywhere.");
  embed.fields.push({ name: "🏁 Game over", value: sum.join("\n").slice(0, 1024) });
  const buttons = [button("Report this question", `qrs:${run.id}:${run.pos}`, 2)];
  if (!run.test && !run.shared) buttons.unshift(button("Share my result", `qsh:${run.id}`, 3));
  return { embeds: [embed], components: [row(...buttons)], allowed_mentions: { parse: [] } };
}

/* ---------- a player's week ---------- */
export async function playerWeek(D, id, wkKey) {
  const rows = (await D.prepare("SELECT day, answered, count, points, time_ms FROM quiz_runs WHERE discord_id = ? AND week = ? AND test = 0").bind(id, wkKey).all()).results || [];
  const played = rows.filter(r => counts(r.answered, r.count));
  return { plays: played.length, days: new Set(played.map(r => r.day)).size, points: rows.reduce((n, r) => n + r.points, 0), time: rows.reduce((n, r) => n + r.time_ms, 0) };
}
export async function streak(D, id, now) {
  const days = new Set(((await D.prepare(`SELECT DISTINCT day FROM quiz_runs WHERE discord_id = ? AND test = 0 AND ${COUNTS_SQL} AND started_at > ?`).bind(id, now - 400 * 86400e3).all()).results || []).map(r => r.day));
  let n = 0, t = now;
  if (!days.has(dayKey(t))) t -= 86400e3;            // not played yet today: the streak still counts up to yesterday
  while (days.has(dayKey(t))) { n++; t -= 86400e3; }
  return n;
}
export async function playerLines(D, id, now) {
  const wk = week(now), w = await playerWeek(D, id, wk.key), st = await streak(D, id, now), out = [];
  out.push(`This week: ${plural(w.points, "point")} from ${plural(w.plays, "game")} on ${plural(w.days, "day")}${st > 1 ? ` · 🔥 ${st}-day streak` : ""}`);
  for (const d of DRAWS) {
    const ok = w.plays >= d.plays && w.days >= d.days;
    out.push(ok ? `🎟️ You're in the ${d.label.split(" (")[0]}!` : `🎟️ ${d.label.split(" (")[0]}: ${d.days ? `${w.days}/${d.days} days, ` : ""}${w.plays}/${d.plays} games`);
  }
  return out;
}

/* ---------- /popquiz ---------- */
async function noteMember(D, i, now) {
  const g = String(i.guild_id || ""), j = i.member && i.member.joined_at ? Date.parse(i.member.joined_at) : null;
  if (g) await D.prepare("INSERT INTO quiz_members (guild_id, discord_id, joined_at, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (guild_id, discord_id) DO UPDATE SET joined_at = COALESCE(excluded.joined_at, joined_at), seen_at = excluded.seen_at")
    .bind(g, String(userOf(i).id), isFinite(j) ? j : null, now).run();
}
const PERM = { ADMIN: 8n, MANAGE_GUILD: 32n };
export function canManage(i) {
  let p = 0n; try { p = BigInt((i.member && i.member.permissions) || "0"); } catch (e) {}
  return !!((p & PERM.ADMIN) || (p & PERM.MANAGE_GUILD));
}
async function blocked(D, s, i) {
  const g = String(i.guild_id || "");
  if (!g) return "Use `/popquiz` in a server that has the Bongsley bot.";
  const sv = await D.prepare("SELECT paused, player_role FROM quiz_servers WHERE guild_id = ?").bind(g).first();
  if (sv && sv.paused) return "The pop quiz is turned off in this server.";
  const roles = (i.member && i.member.roles) || [];
  const allowed = canManage(i) || (sv && sv.player_role && (sv.player_role === g || roles.includes(sv.player_role)));
  if (!allowed) return "The pop quiz here is only for people with the server's quiz player role. Ask the server's owner about it.";
  if (s.paused) return "⏸️ The Bongsley pop quiz is paused right now. Check back soon!";
  return null;
}
export async function prizeLine(D, wkKey) {
  const w = await D.prepare("SELECT prizes FROM quiz_weeks WHERE week = ?").bind(wkKey).first(), list = (w && J(w.prizes)) || [];
  return list.length ? `🎁 This week's prize${list.length === 1 ? "" : "s"} (all to first place): ${list.map(p => `**${p.name}**`).join(", ")}` : "";
}
export async function popquiz(i, env) {
  const D = await db(env), s = await getSettings(D), now = snowflakeTime(i.id), me = String(userOf(i).id);
  const no = await blocked(D, s, i);
  if (no) return reply(no, { ephemeral: true });
  await noteMember(D, i, now);
  const going = await D.prepare("SELECT id FROM quiz_runs WHERE discord_id = ? AND state != 'done' ORDER BY id DESC LIMIT 1").bind(me).first();
  if (going) return reply("You have a game in progress.", { ephemeral: true, components: [row(button("Continue", `qs:cont:${going.id}`, 1))] });
  const win = windowAt(s, now), wk = week(now), st = await weekStyle(D, s, wk.key);
  const played = await D.prepare("SELECT id FROM quiz_runs WHERE discord_id = ? AND win_start = ? AND test = 0").bind(me, win.start).first();
  const lines = [st.style === "normal" ? "" : `**${st.label}**`,
    `${s.count} questions · ${st.seconds} seconds each · one game every ${s.every} hours (the next window opens ${ts(win.end)})`,
    await prizeLine(D, wk.key), ...(await playerLines(D, me, now)), `The week ends ${ts(wk.end)}. Scores: \`/leaderboard\` · where prizes go: \`/wallet\``].filter(Boolean);
  const embed = { title: "🧠 Bongsley pop quiz", description: lines.join("\n"), color: 0x9b6bff, footer: { text: "Only you can see your game. Most points this week wins; the fastest total time breaks a tie." } };
  if (played) { embed.description = `✅ You've played this window. Your next game opens ${ts(win.end)}.\n\n` + embed.description; return reply("", { ephemeral: true, embeds: [embed] }); }
  return reply("", { ephemeral: true, embeds: [embed], components: [row(button("Start", "qs:go", 3))] });
}

/* ---------- starting ---------- */
export async function startGame(i, env, { test = false } = {}) {
  const D = await db(env), s = await getSettings(D), now = snowflakeTime(i.id), me = String(userOf(i).id);
  if (test) { const admin = await adminId(env, D, budget(2)); if (admin !== me) return reply("Only The Bongsley Institute's admin can start a practice game.", { ephemeral: true }); }
  else { const no = await blocked(D, s, i); if (no) return update(no, { embeds: [], components: [] }); }
  const going = await D.prepare("SELECT id FROM quiz_runs WHERE discord_id = ? AND state != 'done' ORDER BY id DESC LIMIT 1").bind(me).first();
  if (going) return continueGame(i, env, going.id);
  const win = windowAt(s, now), wk = week(now), st = await weekStyle(D, s, wk.key);
  const cards = await loadCards(null);
  const qs = await pickGame(D, { discordId: me, count: s.count, mix: s.mix, cards, now });
  if (!qs.length) return update("There aren't any quiz questions yet. Check back soon!", { embeds: [], components: [] });
  const shown = now + 300;      // about when the question appears
  const r = await D.prepare(`INSERT OR IGNORE INTO quiz_runs (discord_id, guild_id, name, week, win_start, day, started_at, test, style, seconds, pause, count, pos, state, shown_at, token, token_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'asking', ?, ?, ?) RETURNING id`)
    .bind(me, String(i.guild_id || ""), nameOf(i), wk.key, test ? now : win.start, dayKey(now), now, test ? 1 : 0, st.style, st.seconds, st.pause, qs.length, shown, String(i.token || ""), now).first();
  if (!r) return update(`✅ You've already played this window. Your next game opens ${ts(win.end)}.`, { embeds: [], components: [] });
  await D.prepare(`INSERT INTO quiz_run_q (run_id, pos, question_id, card_id, topic, kind, question, spec, choices, note, img)
      SELECT ?, key, json_extract(value, '$.question_id'), json_extract(value, '$.card_id'), json_extract(value, '$.topic'), json_extract(value, '$.kind'),
        json_extract(value, '$.question'), json_extract(value, '$.spec'), json_extract(value, '$.choices'), json_extract(value, '$.note'), json_extract(value, '$.img') FROM json_each(?)`)
    .bind(r.id, JSON.stringify(qs.map(q => ({ ...q, spec: JSON.stringify(q.spec), choices: q.choices ? JSON.stringify(q.choices) : null })))).run();
  const ids = qs.map(q => q.question_id).filter(Boolean);
  if (ids.length) await D.prepare("UPDATE quiz_questions SET uses = uses + 1, used_at = ? WHERE id IN (SELECT value FROM json_each(?))").bind(now, JSON.stringify(ids)).run();
  const run = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(r.id).first();
  const q = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = 0").bind(r.id).first();
  return update("", questionView(run, q));
}

/* ---------- answering ---------- */
async function ownRun(D, i, runId) {
  const run = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(runId).first();
  return run && run.discord_id === String(userOf(i).id) ? run : null;
}
/* the Answer button: opens the answer box (or says time's up) */
export async function answerBox(i, env, runId, pos) {
  const D = await db(env), run = await ownRun(D, i, runId), at = snowflakeTime(i.id);
  if (!run) return reply("That isn't your game. Start your own with `/popquiz`.", { ephemeral: true });
  if (run.state !== "asking" || run.pos !== pos) return continueGame(i, env, runId);
  if (at > run.shown_at + run.seconds * 1000 + GRACE) return continueGame(i, env, runId);
  const q = await D.prepare("SELECT kind, question FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(runId, pos).first();
  const label = q.kind === "price" ? "Your guess in WAX" : q.kind === "list" || q.kind === "deans" ? "Name as many as you can" : q.kind === "date" ? "The date" : "Your answer";
  return { type: 9, data: { custom_id: `qxm:${runId}:${pos}`, title: `Question ${pos + 1} of ${run.count}`,
    components: [row({ type: 4, custom_id: "a", label, style: q.kind === "list" || q.kind === "deans" ? 2 : 1, required: true, max_length: 300, placeholder: q.question.replace(/\*\*/g, "").slice(0, 100) })] } };
}
/* An answer (typed, or a multiple-choice button). Shows the result; the next question follows after the pause. */
export async function answerGame(i, env, runId, pos, text, deps = {}) {
  const D = await db(env), at = snowflakeTime(i.id), run = await ownRun(D, i, runId);
  if (!run) return reply("That isn't your game. Start your own with `/popquiz`.", { ephemeral: true });
  if (run.state !== "asking" || run.pos !== pos || at > run.shown_at + run.seconds * 1000 + GRACE) return continueGame(i, env, runId, "⏰ Sorry, time ran out before your answer arrived.");
  const q = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(runId, pos).first();
  const res = scoreSolo(q.kind, J(q.spec) || {}, text);
  const took = Math.min(run.seconds * 1000, Math.max(0, at - run.shown_at)), last = pos >= run.count - 1, now = at;
  const next = last ? null : now + 300 + run.pause * 1000;
  const c = await D.prepare(`UPDATE quiz_runs SET state = ?, next_at = ?, asked = asked + 1, answered = answered + 1, rights = rights + ?, points = points + ?, time_ms = time_ms + ?,
      token = ?, token_at = ?, finished_at = ? WHERE id = ? AND state = 'asking' AND pos = ?`)
    .bind(last ? "done" : "pause", next, res.right, res.points, took, String(i.token || ""), at, last ? now : null, runId, pos).run();
  if (!changed(c)) return continueGame(i, env, runId, "⏰ Sorry, time ran out before your answer arrived.");
  await D.prepare("UPDATE quiz_run_q SET answer = ?, at = ?, took_ms = ?, points = ?, right = ? WHERE run_id = ? AND pos = ?").bind(text.slice(0, 300), at, took, res.points, res.right, runId, pos).run();
  const fresh = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(runId).first();
  const qa = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(runId, pos).first();
  // show the next question by itself after the pause (Cloudflare lets the bot keep working up to 30 seconds after answering)
  if (!last && deps.waitUntil && run.pause <= 25) deps.waitUntil(laterNext(env, runId, pos + 1, String(i.token || ""), run.pause * 1000, deps));
  return update("", await resultView(D, fresh, qa, { final: last }));
}
const realSleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)));
async function laterNext(env, runId, nextPos, token, wait, { sleep = realSleep, now = Date.now } = {}) {
  try {
    await sleep(wait);
    const D = await db(env), run = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(runId).first();
    if (run) await showNext(env, D, budget(3), run, nextPos, token, now());
  } catch (e) { console.log("next question", e && e.message); }
}
/* Move a paused game to its next question and show it in the player's message. */
async function claimNext(D, run, nextPos, now) {
  const c = await D.prepare("UPDATE quiz_runs SET pos = ?, state = 'asking', shown_at = ?, next_at = NULL WHERE id = ? AND state = 'pause' AND pos = ?").bind(nextPos, now, run.id, nextPos - 1).run();
  return changed(c);
}
async function showNext(env, D, b, run, nextPos, token, now) {
  if (!(await claimNext(D, run, nextPos, now + 300))) return false;
  const fresh = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(run.id).first();
  const q = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(run.id, nextPos).first();
  if (token && now - (run.token_at || 0) < TOKEN_LIFE) await editGame(env, b, token, questionView(fresh, q));
  return true;
}
async function editGame(env, b, token, body) {
  try { const r = await discord(env, b, `/webhooks/${env.DISCORD_APP_ID}/${token}/messages/@original`, { method: "PATCH", body }); return r.ok; }
  catch (e) { return false; }
}

/* "Next now" */
export async function nextNow(i, env, runId, nextPos) {
  const D = await db(env), run = await ownRun(D, i, runId), now = snowflakeTime(i.id);
  if (!run) return reply("That isn't your game.", { ephemeral: true });
  if (!(await claimNext(D, run, nextPos, now + 300))) return continueGame(i, env, runId);
  await D.prepare("UPDATE quiz_runs SET token = ?, token_at = ? WHERE id = ?").bind(String(i.token || ""), now, runId).run();
  const fresh = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(runId).first();
  const q = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(runId, nextPos).first();
  return update("", questionView(fresh, q));
}

/* Show wherever the game is now (after "Continue", a late click, or an old message). */
export async function continueGame(i, env, runId, note = "") {
  const D = await db(env), at = snowflakeTime(i.id);
  let run = await ownRun(D, i, runId);
  if (!run) return reply("That isn't your game. Start your own with `/popquiz`.", { ephemeral: true });
  if (run.state === "asking" && at > run.shown_at + run.seconds * 1000 + GRACE) { await timeOut(D, run, at, 0); run = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(runId).first(); }
  if (run.state === "pause") { await claimNext(D, run, run.pos + 1, at + 300); run = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(runId).first(); }
  await D.prepare("UPDATE quiz_runs SET token = ?, token_at = ? WHERE id = ?").bind(String(i.token || ""), at, runId).run();
  const q = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(runId, run.pos).first();
  const view = run.state === "asking" ? questionView(run, q) : await resultView(D, run, q, { final: true });
  return update(note, view);
}

/* ---------- time's up (the once-a-minute run) ---------- */
async function timeOut(D, run, now, pauseMs = run.pause * 1000) {
  const last = run.pos >= run.count - 1;
  const c = await D.prepare("UPDATE quiz_runs SET state = ?, next_at = ?, asked = asked + 1, time_ms = time_ms + ?, finished_at = ? WHERE id = ? AND state = 'asking' AND pos = ? AND shown_at = ?")
    .bind(last ? "done" : "pause", last ? null : now + pauseMs, run.seconds * 1000, last ? now : null, run.id, run.pos, run.shown_at).run();
  if (!changed(c)) return false;
  await D.prepare("UPDATE quiz_run_q SET took_ms = ?, points = 0, right = 0 WHERE run_id = ? AND pos = ? AND at IS NULL").bind(run.seconds * 1000, run.id, run.pos).run();
  return true;
}
/* The next game step due before `end`: { at, run } or null. */
export async function soloDue(D, end) {
  const r = await D.prepare(`SELECT *, CASE WHEN state = 'asking' THEN shown_at + seconds * 1000 + ${GRACE + 500} ELSE next_at + 3000 END AS due_at
      FROM quiz_runs WHERE state IN ('asking', 'pause') AND (CASE WHEN state = 'asking' THEN shown_at + seconds * 1000 + ${GRACE + 500} ELSE next_at + 3000 END) <= ? ORDER BY due_at LIMIT 1`).bind(end).first();
  return r ? { at: r.due_at, run: r } : null;
}
export async function soloStep(env, D, b, run, now) {
  if (run.state === "asking") {
    if (!(await timeOut(D, run, now))) return;
    const fresh = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(run.id).first();
    const q = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(run.id, run.pos).first();
    if (run.token && now - (run.token_at || 0) < TOKEN_LIFE) await editGame(env, b, run.token, await resultView(D, fresh, q, { final: fresh.state === "done" }));
  } else if (run.state === "pause") await showNext(env, D, b, run, run.pos + 1, run.token, now);
}
export async function soloCallsSoon(D, now) {
  const r = await D.prepare("SELECT COUNT(*) AS n FROM quiz_runs WHERE state IN ('asking', 'pause') AND COALESCE(next_at, shown_at + seconds * 1000) <= ?").bind(now + 60000).first();
  return (r && r.n) || 0;
}

/* ---------- sharing ---------- */
export async function shareGame(i, env, runId) {
  const D = await db(env), run = await ownRun(D, i, runId);
  if (!run || run.state !== "done" || run.test) return reply("There's nothing to share yet.", { ephemeral: true });
  const c = await D.prepare("UPDATE quiz_runs SET shared = 1 WHERE id = ? AND shared = 0").bind(runId).run();
  if (!changed(c)) return reply("You already shared this game.", { ephemeral: true });
  const qs = (await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? ORDER BY pos").bind(runId).all()).results || [];
  const st = await streak(D, run.discord_id, snowflakeTime(i.id));
  return { type: 4, data: { content: `🧠 **${run.name}** scored **${plural(run.points, "point")}** in the Bongsley pop quiz\n${qs.map(mark).join(" ")}${st > 1 ? ` · 🔥 ${st}-day streak` : ""}\nPlay with \`/popquiz\``, allowed_mentions: { parse: [] } } };
}

/* ---------- reporting a question from a game ---------- */
export function reportBox(runId, pos) {
  return { type: 9, data: { custom_id: `qrsm:${runId}:${pos}`, title: "Report this question",
    components: [row({ type: 4, custom_id: "why", label: "What's wrong with it?", style: 2, required: true, max_length: 500, placeholder: "e.g. the answer is wrong, or another answer should count" })] } };
}
export async function reportGame(i, env, runId, pos, why) {
  const D = await db(env), q = await D.prepare("SELECT question, kind, spec FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(runId, pos).first();
  if (!q) return reply("That question isn't around any more.", { ephemeral: true });
  const text = `${q.question.replace(/\*\*/g, "")} (answer: ${rightAnswer(q)})`.slice(0, 600);
  await D.prepare("INSERT INTO quiz_reports (round_id, discord_id, name, note, at, question) VALUES (0, ?, ?, ?, ?, ?)").bind(String(userOf(i).id), nameOf(i), why, Date.now(), text).run();
  return { text };
}
