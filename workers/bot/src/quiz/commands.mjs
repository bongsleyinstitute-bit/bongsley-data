/* Quiz commands and buttons:
   /popquiz          anyone: play your game for this 6-hour window (only you see it)
   /leaderboard      this week's (or last week's) scores
   /wallet           where to send a prize if you win
   /quiz ...         server owners (Manage Server): setup (results channel, nickname, roles), host (a role that may start
                     events), pause, resume, stop, status
   /quizevent ...    server owners or the quiz host role: start or stop a quiz event in this server
   /bongsley ...     the Institute's admin only: status, schedule, week, pause, resume, test, prize, review, reports */
import { db } from "../../../shared/schema.mjs";
import { reply, update, button, row, modal, modalValue, snowflakeTime, dm, discord, budget, SITE } from "../discord.mjs";
import { getSettings, saveSettings, adminId, windowAt, weekStyle, STYLES, DRAWS } from "./settings.mjs";
import { createSession } from "./engine.mjs";
import { standings, reservePrize, prizeAssets, thcBalance, reviewAward, awardLabel, CHAMP, DUNCE } from "./awards.mjs";
import { popquiz, startGame, answerBox, answerGame, nextNow, continueGame, shareGame, reportBox, reportGame, prizeLine } from "./solo.mjs";
import { week } from "./time.mjs";

const T = { SUB: 1, STRING: 3, INT: 4, BOOL: 5, USER: 6, CHANNEL: 7, ROLE: 8 };
const WHERE = { integration_types: [0], contexts: [0] };
const STYLE_CHOICES = [{ name: "Regular", value: "normal" }, { name: "Open-book (more time)", value: "open" }, { name: "Lightning (less time)", value: "lightning" }];
export const QUIZ_COMMANDS = [
  { name: "popquiz", description: "Play the Bongsley pop quiz: 6 questions, once every 6 hours (only you see it)", ...WHERE },
  { name: "leaderboard", description: "Bongsley pop quiz scores", ...WHERE, contexts: [0, 1],
    options: [{ type: T.STRING, name: "week", description: "Which week", choices: [{ name: "This week", value: "this" }, { name: "Last week", value: "last" }] }] },
  { name: "wallet", description: "Where to send a quiz prize if you win", ...WHERE, contexts: [0, 1],
    options: [{ type: T.STRING, name: "account", description: "Your WAX wallet name (leave empty to see yours)", max_length: 12 }] },
  { name: "quiz", description: "Set up the Bongsley pop quiz in this server", ...WHERE, default_member_permissions: "32",
    options: [
      { type: T.SUB, name: "setup", description: "Choose where weekly results and quiz events go, and what's allowed", options: [
        { type: T.CHANNEL, name: "channel", description: "Where weekly results and quiz events are posted", required: true, channel_types: [0] },
        { type: T.BOOL, name: "nickname", description: "Allow the weekly \"Dunce Cap Wearer\" nickname here (default yes)" },
        { type: T.BOOL, name: "roles", description: `Allow the ${CHAMP} and ${DUNCE} roles here (default yes)` }] },
      { type: T.SUB, name: "players", description: "Let a role play /popquiz here (leave empty: only Manage Server)", options: [
        { type: T.ROLE, name: "role", description: "The role that may play /popquiz (choose @everyone for everyone)" }] },
      { type: T.SUB, name: "host", description: "Let a role start quiz events here (leave empty to remove it)", options: [
        { type: T.ROLE, name: "role", description: "The role that may use /quizevent" }] },
      { type: T.SUB, name: "pause", description: "Turn /popquiz and results posts off here for now" },
      { type: T.SUB, name: "resume", description: "Turn /popquiz and results posts back on here" },
      { type: T.SUB, name: "stop", description: "Turn the quiz setup off in this server" },
      { type: T.SUB, name: "status", description: "How the quiz is set up here" }] },
  { name: "quizevent", description: "Run a quiz event in this server (owners and the quiz host role)", ...WHERE,
    options: [
      { type: T.SUB, name: "start", description: "Questions for everyone here at once, on their own scoreboard", options: [
        { type: T.INT, name: "questions", description: "How many questions (1-100)", required: true, min_value: 1, max_value: 100 },
        { type: T.INT, name: "every", description: "Seconds from one question to the next (30-600, default 60)", min_value: 30, max_value: 600 },
        { type: T.INT, name: "answer_time", description: "Seconds to answer (default: every minus 15)", min_value: 15, max_value: 585 },
        { type: T.STRING, name: "title", description: "A name for the event", max_length: 60 },
        { type: T.BOOL, name: "prize", description: "The Bongsley Institute only: a random NFT from the prize wallet for the winner" }] },
      { type: T.SUB, name: "stop", description: "Stop this server's running quiz events" }] },
  { name: "bongsley", description: "Bongsley Institute admin", ...WHERE, default_member_permissions: "8",
    options: [
      { type: T.SUB, name: "status", description: "Quiz settings, this week, prize wallet" },
      { type: T.SUB, name: "schedule", description: "Change the game settings", options: [
        { type: T.INT, name: "every", description: "Hours per play window (1-24)", min_value: 1, max_value: 24 },
        { type: T.INT, name: "first_hour", description: "First window's hour, Eastern (0-23; 0 = midnight)", min_value: 0, max_value: 23 },
        { type: T.INT, name: "questions", description: "Questions per game (1-20)", min_value: 1, max_value: 20 },
        { type: T.INT, name: "price", description: "Price questions per 6 (0-6)", min_value: 0, max_value: 6 },
        { type: T.INT, name: "hemp", description: "Hemp Paper questions per 6 (0-6)", min_value: 0, max_value: 6 },
        { type: T.INT, name: "bongsley", description: "Bongsley questions per 6 (0-6)", min_value: 0, max_value: 6 },
        { type: T.INT, name: "seconds", description: "Regular weeks: seconds to answer (10-300)", min_value: 10, max_value: 300 },
        { type: T.INT, name: "pause", description: "Regular weeks: seconds the answer shows before the next question (3-25)", min_value: 3, max_value: 25 },
        { type: T.INT, name: "min_account_days", description: "Hold prizes for review if the Discord account is newer than this (0 = off)", min_value: 0, max_value: 365 }] },
      { type: T.SUB, name: "week", description: "Make a week open-book or lightning", options: [
        { type: T.STRING, name: "style", description: "The week's style", required: true, choices: STYLE_CHOICES },
        { type: T.STRING, name: "which", description: "Which week (default: next week)", choices: [{ name: "This week", value: "this" }, { name: "Next week", value: "next" }] },
        { type: T.INT, name: "seconds", description: "Seconds to answer (default: the style's usual)", min_value: 5, max_value: 300 },
        { type: T.INT, name: "pause", description: "Seconds the answer shows (3-25)", min_value: 3, max_value: 25 }] },
      { type: T.SUB, name: "pause", description: "Pause /popquiz everywhere" },
      { type: T.SUB, name: "resume", description: "Resume /popquiz" },
      { type: T.SUB, name: "test", description: "Play a practice game (doesn't count anywhere)" },
      { type: T.SUB, name: "prize", description: "Prizes, drawings and the prize wallet" },
      { type: T.SUB, name: "review", description: "Prizes held for your review" },
      { type: T.SUB, name: "reports", description: "Recent \"Report this question\" reports" }] }
];

const userOf = i => (i.member && i.member.user) || i.user || {};
const nameOf = i => String((i.member && i.member.nick) || userOf(i).global_name || userOf(i).username || "someone").slice(0, 40);
const sub = i => ((i.data && i.data.options) || [])[0] || {};
const opt = (o, name) => { const x = (o.options || []).find(y => y.name === name); return x ? x.value : undefined; };
const t = ms => `<t:${Math.floor(ms / 1000)}:f>`;
const rel = ms => `<t:${Math.floor(ms / 1000)}:R>`;
const validName = a => typeof a === "string" && /^[a-z1-5.]{1,12}$/.test(a) && !a.endsWith(".");
const secs = ms => Math.round(ms / 100) / 10 + "s";
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const parts = id => String(id).split(":");

/* ---------- buttons and answer boxes (called from ../commands.mjs) ---------- */
export async function quizComponent(i, env, deps = {}) {
  const id = String(i.data.custom_id), p = parts(id);
  if (id === "qs:go") return startGame(i, env);
  if (id === "qs:test") return startGame(i, env, { test: true });
  if (p[0] === "qs" && p[1] === "cont") return continueGame(i, env, Number(p[2]));
  if (p[0] === "qo") {
    const D = await db(env), q = await D.prepare("SELECT choices FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(Number(p[1]), Number(p[2])).first();
    const choice = (J(q && q.choices, []) || [])[Number(p[3])];
    if (choice == null) return continueGame(i, env, Number(p[1]));
    return answerGame(i, env, Number(p[1]), Number(p[2]), choice, deps);
  }
  if (p[0] === "qx") return answerBox(i, env, Number(p[1]), Number(p[2]));
  if (p[0] === "qn") return nextNow(i, env, Number(p[1]), Number(p[2]));
  if (p[0] === "qsh") return shareGame(i, env, Number(p[1]));
  if (p[0] === "qrs") return reportBox(Number(p[1]), Number(p[2]));
  if (p[0] === "qa") return liveAnswerBox(i, env);
  if (p[0] === "qca") return liveChoice(i, env, Number(p[1]), Number(p[2]));
  if (p[0] === "qr") return liveReportBox(i);
  if (p[0] === "qv") return reviewButton(i, env, p[1] === "ok", p.slice(2).join(":"));
  return null;
}
export async function quizModal(i, env, deps = {}) {
  const id = String(i.data.custom_id), p = parts(id);
  if (p[0] === "qxm") return answerGame(i, env, Number(p[1]), Number(p[2]), modalValue(i, "a").trim().slice(0, 300), deps);
  if (p[0] === "qrsm") {
    const why = modalValue(i, "why").trim().slice(0, 500), r = await reportGame(i, env, Number(p[1]), Number(p[2]), why);
    if (r.text) await tellAdmin(env, `🚩 **Question report** from ${nameOf(i)}:\n> ${r.text}\n${why ? "Their note: " + why : "(no note)"}\nSee all with \`/bongsley reports\`.`);
    return r.type ? r : reply("Thanks! The report was sent to The Bongsley Institute.", { ephemeral: true });
  }
  if (p[0] === "qm") return liveAnswerSubmit(i, env);
  if (p[0] === "qrm") return liveReportSubmit(i, env);
  return null;
}
async function tellAdmin(env, content) {
  const D = await db(env), b = budget(6), admin = await adminId(env, D, b);
  if (admin) await dm(env, b, admin, { content: content.slice(0, 1900) }).catch(() => false);
}
async function reviewButton(i, env, ok, award) {
  const D = await db(env), admin = await adminId(env, D, budget(2));
  if (admin !== String(userOf(i).id)) return reply("Only The Bongsley Institute's admin can do this.", { ephemeral: true });
  const done = await reviewAward(D, award, ok);
  const a = await D.prepare("SELECT prize_name FROM quiz_awards WHERE award = ?").bind(award).first();
  if (!done) return reply("This one was already decided.", { ephemeral: true });
  return update(`${ok ? "✅ Sending" : "➡️ Passing on"} **${(a && a.prize_name) || "the prize"}** (${awardLabel(award)}).${ok ? " The winner will be asked for a wallet if they don't have one." : " It goes to the next person in line (they're checked too)."}`, { components: [] });
}

/* ---------- live events: answering ---------- */
const LABELS = { price: "Your guess in WAX", list: "Name as many as you can", deans: "Name as many as you can", date: "The date", number: "Your answer", text: "Your answer" };
async function liveAnswerBox(i, env) {
  const id = Number(parts(i.data.custom_id)[1]), D = await db(env), now = snowflakeTime(i.id);
  const r = await D.prepare("SELECT id, kind, question, closes_at, opened, revealed FROM quiz_rounds WHERE id = ?").bind(id).first();
  if (!r || !r.opened || r.revealed || now >= r.closes_at) return reply("⏰ Time's up for this question.", { ephemeral: true });
  const mine = await D.prepare("SELECT answer FROM quiz_answers WHERE round_id = ? AND discord_id = ?").bind(id, String(userOf(i).id)).first();
  if (mine) return reply(`You already answered: “${mine.answer}”. Results ${rel(r.closes_at)}.`, { ephemeral: true });
  const q = r.question.replace(/\*\*/g, "");
  return modal("qm:" + id, "Your answer", [{ custom_id: "a", label: LABELS[r.kind] || "Your answer", style: r.kind === "list" || r.kind === "deans" ? 2 : 1, max_length: 300, placeholder: q }]);
}
async function saveLive(i, env, id, text, at) {
  const D = await db(env);
  const r = await D.prepare("SELECT closes_at, opened, revealed FROM quiz_rounds WHERE id = ?").bind(id).first();
  if (!r || !r.opened || r.revealed || at >= r.closes_at + 1000) return reply("⏰ Sorry, time ran out before your answer arrived.", { ephemeral: true });
  if (!text) return reply("That answer was empty.", { ephemeral: true });
  const res = await D.prepare("INSERT OR IGNORE INTO quiz_answers (round_id, discord_id, guild_id, name, answer, at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, String(userOf(i).id), String(i.guild_id || ""), nameOf(i), text, at).run();
  if (!(res.meta && res.meta.changes)) return reply("You already answered this one.", { ephemeral: true });
  return reply(`✅ Got it: “${text}”. Results ${rel(r.closes_at)}.`, { ephemeral: true });
}
async function liveAnswerSubmit(i, env) { return saveLive(i, env, Number(parts(i.data.custom_id)[1]), modalValue(i, "a").trim().slice(0, 300), snowflakeTime(i.id)); }
async function liveChoice(i, env, id, n) {
  const D = await db(env), r = await D.prepare("SELECT answer FROM quiz_rounds WHERE id = ?").bind(id).first();
  const choice = ((J(r && r.answer, {}) || {}).choices || [])[n];
  if (choice == null) return reply("⏰ Time's up for this question.", { ephemeral: true });
  return saveLive(i, env, id, choice, snowflakeTime(i.id));
}
function liveReportBox(i) {
  const id = parts(i.data.custom_id)[1];
  return modal("qrm:" + id, "Report this question", [{ custom_id: "why", label: "What's wrong with it?", style: 2, max_length: 500, placeholder: "e.g. the answer is wrong, or another answer should count" }]);
}
async function liveReportSubmit(i, env) {
  const id = Number(parts(i.data.custom_id)[1]), D = await db(env), why = modalValue(i, "why").trim().slice(0, 500);
  const r = await D.prepare("SELECT question FROM quiz_rounds WHERE id = ?").bind(id).first();
  if (!r) return reply("That question isn't around any more.", { ephemeral: true });
  await D.prepare("INSERT INTO quiz_reports (round_id, discord_id, name, note, at, question) VALUES (?, ?, ?, ?, ?, ?)").bind(id, String(userOf(i).id), nameOf(i), why, Date.now(), r.question.slice(0, 600)).run();
  await tellAdmin(env, `🚩 **Question report** from ${nameOf(i)}:\n> ${r.question.slice(0, 300)}\n${why ? "Their note: " + why : "(no note)"}\nSee all with \`/bongsley reports\`.`);
  return reply("Thanks! The report was sent to The Bongsley Institute.", { ephemeral: true });
}

/* ---------- /leaderboard and /wallet ---------- */
async function verifiedSet(D, ids) {
  if (!ids.length) return new Set();
  const r = await D.prepare("SELECT DISTINCT discord_id FROM wallets WHERE source = 'verified' AND discord_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all();
  return new Set((r.results || []).map(x => x.discord_id));
}
export async function leaderboard(i, env) {
  const D = await db(env), now = snowflakeTime(i.id), which = opt({ options: (i.data && i.data.options) || [] }, "week") || "this";
  const wk = which === "last" ? week(week(now).start - 1000) : week(now);
  const rows = await standings(D, wk.key), me = String(userOf(i).id);
  const top = rows.slice(0, 10), v = await verifiedSet(D, top.map(r => r.id));
  const lines = top.map((r, n) => `${["🥇", "🥈", "🥉"][n] || (n + 1) + "."} ${r.name}${v.has(r.id) ? " ✓" : ""}: **${r.pts}** · ${r.plays} game${r.plays === 1 ? "" : "s"} · ${secs(r.time)}`);
  const pos = rows.findIndex(r => r.id === me);
  if (pos >= 10) lines.push(`…\n${pos + 1}. you: **${rows[pos].pts}** · ${rows[pos].plays} games · ${secs(rows[pos].time)}`);
  const st = await weekStyle(D, await getSettings(D), wk.key), prize = await prizeLine(D, wk.key);
  const desc = [st.style !== "normal" ? `**${st.label}**` : "", lines.join("\n") || "No scores yet.", which === "last" ? "" : `\nThe week ends ${rel(wk.end)}.`, prize].filter(Boolean).join("\n");
  return reply("", { embeds: [{ title: `🧠 Bongsley pop quiz · ${which === "last" ? "last week" : "this week"}`, description: desc, color: 0x9b6bff,
    footer: { text: `✓ = wallet verified at bongsleyinstitute.com/account · ties go to the fastest total time · play with /popquiz` } }] });
}
async function accountExists(name) {
  for (const h of ["https://wax.greymass.com", "https://api.wax.alohaeos.com"]) {
    try {
      const r = await fetch(h + "/v1/chain/get_account", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account_name: name }), signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
      if (r.status === 500 || r.status === 400) { const j = await r.json().catch(() => null); if (j && j.error) return false; }
    } catch (e) {}
  }
  return null;   // couldn't check
}
export async function wallet(i, env) {
  const D = await db(env), me = String(userOf(i).id), raw = String(opt({ options: (i.data && i.data.options) || [] }, "account") || "").trim().toLowerCase();
  if (!raw) {
    const p = await D.prepare("SELECT prize_wallet FROM quiz_players WHERE discord_id = ?").bind(me).first();
    const v = await D.prepare("SELECT account FROM wallets WHERE discord_id = ? AND source = 'verified' ORDER BY created_at").bind(me).all();
    const ver = (v.results || []).map(x => x.account);
    const where = p && p.prize_wallet ? `\`${p.prize_wallet}\`` : ver.length ? `\`${ver[0]}\` (your first verified wallet)` : "nowhere yet";
    return reply(`Quiz prizes go to: ${where}.${ver.length ? `\nVerified on the site ✓: ${ver.map(x => "`" + x + "`").join(", ")}` : ""}\nSet one with \`/wallet yourwalletname\`, or link and verify wallets at <${SITE}/account/>.`, { ephemeral: true });
  }
  if (!validName(raw)) return reply("That isn't a WAX wallet name (up to 12 characters: a-z, 1-5 and dots).", { ephemeral: true });
  const ok = await accountExists(raw);
  if (ok === false) return reply(`There's no WAX account called \`${raw}\`.`, { ephemeral: true });
  await D.prepare("INSERT INTO quiz_players (discord_id, prize_wallet, updated_at) VALUES (?, ?, ?) ON CONFLICT (discord_id) DO UPDATE SET prize_wallet = excluded.prize_wallet, updated_at = excluded.updated_at").bind(me, raw, Date.now()).run();
  return reply(`✅ Quiz prizes will go to \`${raw}\`. Double-check the spelling: prizes sent to the wrong wallet can't be taken back.${ok === null ? " (I couldn't check the WAX servers just now, so make sure it exists.)" : ""}\nVerify it at <${SITE}/account/> to get a ✓ on the leaderboard.`, { ephemeral: true });
}

/* ---------- /quiz (server owners) ---------- */
export async function quizCmd(i, env) {
  const D = await db(env), o = sub(i), g = String(i.guild_id || ""), now = snowflakeTime(i.id);
  if (!g) return reply("Use this in a server.", { ephemeral: true });
  const cur = await D.prepare("SELECT * FROM quiz_servers WHERE guild_id = ?").bind(g).first();
  if (o.name === "setup") {
    const ch = String(opt(o, "channel")), nick = opt(o, "nickname"), roles = opt(o, "roles");
    const b = budget(3);
    const test = await discord(env, b, `/channels/${ch}/messages`, { method: "POST", body: { content: "🧠 The Bongsley pop quiz's weekly results and this server's quiz events will be posted here.", allowed_mentions: { parse: [] } } });
    if (!test.ok) return reply(`I can't post in <#${ch}>. In that channel's settings → Permissions, let my role **View Channel**, **Send Messages** and **Embed Links**, then try again.`, { ephemeral: true });
    await D.prepare(`INSERT INTO quiz_servers (guild_id, channel_id, global, nick, roles, paused, set_by, updated_at) VALUES (?, ?, 1, ?, ?, 0, ?, ?)
        ON CONFLICT (guild_id) DO UPDATE SET channel_id = excluded.channel_id, global = 1, nick = excluded.nick, roles = excluded.roles, paused = 0, set_by = excluded.set_by, updated_at = excluded.updated_at`)
      .bind(g, ch, nick === false ? 0 : 1, roles === false ? 0 : 1, String(userOf(i).id), now).run();
    return reply([`✅ Weekly results and quiz events will be posted in <#${ch}>.`,
      "Who can play `/popquiz` here: only people with Manage Server until you pick a role with `/quiz players role:@TheRole` (6 questions, once every 6 hours, only they see it).",
      `Weekly "Dunce Cap Wearer" nickname here: ${nick === false ? "off" : "on"} · ${CHAMP} and ${DUNCE} roles here: ${roles === false ? "off" : "on"}.`,
      nick === false && roles === false ? "" : "For nicknames and roles to work, my role needs **Manage Nicknames** and **Manage Roles**, and must sit above the members' roles in Server Settings → Roles. Nobody can change the server owner's nickname.",
      "To let a role run quiz events here: `/quiz host role:@TheRole`."].filter(Boolean).join("\n"), { ephemeral: true });
  }
  if (!cur) return reply("The quiz isn't set up here yet. Use `/quiz setup` first.", { ephemeral: true });
  if (o.name === "players") {
    const role = opt(o, "role");
    await D.prepare("UPDATE quiz_servers SET player_role = ?, updated_at = ? WHERE guild_id = ?").bind(role ? String(role) : "", now, g).run();
    return reply(!role ? "✅ Only people with Manage Server can play `/popquiz` here now." : String(role) === g ? "✅ Everyone here can play `/popquiz` now." : `✅ People with <@&${role}> (and anyone with Manage Server) can play \`/popquiz\` here now.`, { ephemeral: true });
  }
  if (o.name === "host") {
    const role = opt(o, "role");
    await D.prepare("UPDATE quiz_servers SET host_role = ?, updated_at = ? WHERE guild_id = ?").bind(role ? String(role) : "", now, g).run();
    return reply(role ? `✅ People with <@&${role}> can now start and stop quiz events here with \`/quizevent\`.` : "✅ Only people with Manage Server can start quiz events here now.", { ephemeral: true });
  }
  if (o.name === "pause" || o.name === "resume") {
    await D.prepare("UPDATE quiz_servers SET paused = ?, updated_at = ? WHERE guild_id = ?").bind(o.name === "pause" ? 1 : 0, now, g).run();
    return reply(o.name === "pause" ? "⏸️ Paused: `/popquiz` and results posts are off here until `/quiz resume`." : "▶️ Resumed: `/popquiz` and results posts are on here again.", { ephemeral: true });
  }
  if (o.name === "stop") {
    await D.prepare("DELETE FROM quiz_servers WHERE guild_id = ?").bind(g).run();
    return reply("The quiz setup is off in this server (no results posts, roles or nicknames). Scores already earned stay on the leaderboard. Use `/quiz setup` to turn it on again.", { ephemeral: true });
  }
  return reply([`Results and events channel: <#${cur.channel_id}>${cur.paused ? " (⏸️ paused)" : ""}`,
    `Dunce nickname: ${cur.nick ? "on" : "off"} · roles: ${cur.roles ? "on" : "off"}`,
    `Who can play /popquiz: ${cur.player_role ? (cur.player_role === g ? "everyone" : `<@&${cur.player_role}>`) + " and Manage Server" : "Manage Server only (set a role with /quiz players)"}`,
    `Quiz host role: ${cur.host_role ? `<@&${cur.host_role}>` : "none (Manage Server only)"}`].join("\n"), { ephemeral: true });
}

/* ---------- /quizevent (this server only) ---------- */
const PERM = { ADMIN: 8n, MANAGE_GUILD: 32n };
function canHost(i, sv) {
  let p = 0n; try { p = BigInt((i.member && i.member.permissions) || "0"); } catch (e) {}
  if ((p & PERM.ADMIN) || (p & PERM.MANAGE_GUILD)) return true;
  return !!(sv && sv.host_role && ((i.member && i.member.roles) || []).includes(sv.host_role));
}
export async function quizEventCmd(i, env) {
  const D = await db(env), o = sub(i), g = String(i.guild_id || ""), now = snowflakeTime(i.id), me = String(userOf(i).id);
  if (!g) return reply("Use this in a server.", { ephemeral: true });
  const sv = await D.prepare("SELECT channel_id, host_role FROM quiz_servers WHERE guild_id = ?").bind(g).first();
  if (!canHost(i, sv)) return reply("Only people with Manage Server (or the quiz host role set with `/quiz host`) can run quiz events here.", { ephemeral: true });
  if (o.name === "stop") {
    const live = ((await D.prepare("SELECT id, servers FROM quiz_sessions WHERE kind = 'event' AND status IN ('planned', 'running')").all()).results || [])
      .filter(s => (J(s.servers, []) || []).some(x => x.g === g)).map(x => x.id);
    if (!live.length) return reply("No quiz events are running here.", { ephemeral: true });
    await D.batch([
      D.prepare("UPDATE quiz_sessions SET status = 'stopped' WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(live)),
      D.prepare("UPDATE quiz_rounds SET opened = 1, revealed = 1, question = '(stopped)' WHERE opened = 0 AND session_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(live))
    ]);
    return reply(`⏹️ Stopped. A question that's already open still shows its answer, then the final scores go out.`, { ephemeral: true });
  }
  const b = budget(8), admin = await adminId(env, D, b);
  const count = opt(o, "questions"), every = opt(o, "every") || 60, seconds = opt(o, "answer_time") || Math.max(15, every - 15);
  if (seconds > every - 5) return reply(`The answer time (${seconds}s) has to be at least 5 seconds shorter than the time between questions (${every}s).`, { ephemeral: true });
  const wantPrize = opt(o, "prize") === true;
  if (wantPrize && admin !== me) return reply("Prizes from the Bongsley prize wallet are only for The Bongsley Institute's own events. Server prizes are coming later.", { ephemeral: true });
  const running = ((await D.prepare("SELECT servers FROM quiz_sessions WHERE kind = 'event' AND status IN ('planned', 'running')").all()).results || []).some(s => (J(s.servers, []) || []).some(x => x.g === g));
  if (running) return reply("A quiz event is already running here. Stop it first with `/quizevent stop`.", { ephemeral: true });
  const ch = sv ? sv.channel_id : String(i.channel_id || (i.channel && i.channel.id) || "");
  const startsAt = Math.ceil((now + 5000) / 60000) * 60000 + 5000;   // just after the bot's next once-a-minute run
  const title = opt(o, "title") || "Quiz event";
  const sess = await createSession(D, { title, servers: [{ g, c: ch }], count, seconds, gap: every - seconds, startsAt, prize: wantPrize ? 1 : 0, by: me }, now);
  let prizeLine = "";
  if (wantPrize) {
    const p = await reservePrize(env, D, b, "event:" + sess.id, now).catch(() => null);
    if (p) { await D.prepare("UPDATE quiz_sessions SET prize_name = ? WHERE id = ?").bind(p.name, sess.id).run(); prizeLine = `\n🎁 Prize: **${p.name}**.`; }
    else prizeLine = "\n⚠️ No prize: the prize wallet has no unpromised NFTs (or couldn't be read).";
  }
  return reply(`✅ **${title}**: ${count} question${count === 1 ? "" : "s"}, one every ${every} seconds (${seconds}s to answer), starting ${rel(startsAt)} in <#${ch}>. It ends about ${rel(sess.endsAt)}. Everyone here answers the same questions; it has its own scoreboard (not the weekly leaderboard).${prizeLine}`, { ephemeral: true });
}

/* ---------- /bongsley (admin) ---------- */
export async function bongsleyCmd(i, env) {
  const D = await db(env), o = sub(i), now = snowflakeTime(i.id), me = String(userOf(i).id), b = budget(10);
  const admin = await adminId(env, D, b);
  if (!admin || admin !== me) return reply("Only The Bongsley Institute's admin can use this.", { ephemeral: true });
  const s = await getSettings(D), cur = week(now), nx = week(cur.end + 1000);
  const mixText = m => `${m.price} price, ${m.hemp} Hemp Paper, ${m.bongsley} Bongsley`;
  if (o.name === "status") {
    const win = windowAt(s, now), st = await weekStyle(D, s, cur.key), nst = await weekStyle(D, s, nx.key);
    const sv = await D.prepare("SELECT COUNT(*) AS n FROM quiz_servers").first();
    const qs = (await D.prepare("SELECT CASE WHEN lower(source) LIKE '%bongsley%' THEN 'bongsley' ELSE 'hemp' END AS g, COUNT(*) AS n FROM quiz_questions WHERE scope = 'bongsley' AND active = 1 GROUP BY g").all()).results || [];
    const games = await D.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT discord_id) AS p FROM quiz_runs WHERE week = ? AND test = 0").bind(cur.key).first();
    return reply([`**/popquiz:** ${s.paused ? "⏸️ paused" : "on"} · ${s.count} questions (${mixText(s.mix)} per 6) · a window every ${s.every} hours from ${s.firstHour}:00 Eastern · this window ends ${t(win.end)}`,
      `This week: ${st.label} (${st.seconds}s to answer, ${st.pause}s pause) · next week: ${nst.label}`,
      `Games this week: ${(games && games.n) || 0} by ${(games && games.p) || 0} players · servers set up: ${(sv && sv.n) || 0}`,
      `Questions: ${qs.map(x => `${x.n} ${x.g === "bongsley" ? "Bongsley" : "Hemp Paper"}`).join(", ") || "none yet"} (plus price questions from the Price Board)`,
      `Prizes for newer Discord accounts (under ${s.minAccountDays} days) are held for review.`,
      `Questions: <${SITE}/quiz-questions/> · prizes: <${SITE}/quiz-prizes/>`].join("\n"), { ephemeral: true });
  }
  if (o.name === "schedule") {
    const n = { ...s, mix: { ...s.mix } };
    for (const [k, key] of [["every", "every"], ["first_hour", "firstHour"], ["questions", "count"], ["seconds", "seconds"], ["pause", "pause"], ["min_account_days", "minAccountDays"]]) { const v = opt(o, k); if (v !== undefined) n[key] = v; }
    for (const k of ["price", "hemp", "bongsley"]) { const v = opt(o, k); if (v !== undefined) n.mix[k] = v; }
    if (!(n.mix.price + n.mix.hemp + n.mix.bongsley)) return reply("At least one kind of question is needed.", { ephemeral: true });
    await saveSettings(D, n);
    return reply(`✅ Games: ${n.count} questions (${mixText(n.mix)} per 6), one game per ${n.every}-hour window from ${n.firstHour}:00 Eastern. Regular weeks: ${n.seconds}s to answer, ${n.pause}s pause. Review prizes for accounts newer than ${n.minAccountDays} days.`, { ephemeral: true });
  }
  if (o.name === "week") {
    const wk = opt(o, "which") === "this" ? cur : nx, style = opt(o, "style");
    await D.prepare(`INSERT INTO quiz_weeks (week, style, seconds, pause, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (week) DO UPDATE SET style = excluded.style, seconds = excluded.seconds, pause = excluded.pause, updated_at = excluded.updated_at`)
      .bind(wk.key, style, opt(o, "seconds") || null, opt(o, "pause") == null ? null : opt(o, "pause"), now).run();
    const st = await weekStyle(D, s, wk.key);
    return reply(`✅ The week starting ${t(wk.start)}: ${st.label} · ${st.seconds}s to answer, ${st.pause}s pause.${wk === cur ? " (Games already started keep their timing.)" : ""}`, { ephemeral: true });
  }
  if (o.name === "pause" || o.name === "resume") {
    await saveSettings(D, { ...s, paused: o.name === "pause" });
    return reply(o.name === "pause" ? "⏸️ /popquiz is paused everywhere. `/bongsley resume` to start again." : "▶️ /popquiz is on again.", { ephemeral: true });
  }
  if (o.name === "test") return reply("A practice game: the same as `/popquiz`, but it doesn't count anywhere and doesn't use your window.", { ephemeral: true, components: [row(button("Start practice", "qs:test", 3))] });
  if (o.name === "prize") {
    const weeks = (await D.prepare("SELECT week, prizes, source, style FROM quiz_weeks WHERE week IN (?, ?)").bind(cur.key, nx.key).all()).results || [];
    const wline = (wk, label) => { const w = weeks.find(x => x.week === wk.key), p = J(w && w.prizes, []); return `${label}: ${p.length ? p.map(x => `**${x.name}**`).join(", ") + (w.source === "random" ? " (random)" : "") : "none picked yet"}`; };
    const act = (await D.prepare("SELECT award, prize_name, status, prize_wallet FROM quiz_awards WHERE status IN ('check', 'review', 'approved', 'skip', 'awaiting_wallet', 'ready', 'sending', 'failed') ORDER BY updated_at DESC LIMIT 10").all()).results || [];
    const have = await prizeAssets(env, b).catch(() => null), thc = await thcBalance(env, b);
    return reply([wline(cur, "This week"), wline(nx, "Next week"), `Drawings each week: ${DRAWS.map(d => d.label).join("; ")}.`,
      ...act.map(a => `• ${awardLabel(a.award)}: **${a.prize_name}** · ${a.status}${a.prize_wallet ? " → " + a.prize_wallet : ""}`),
      `Prize wallet: ${have ? have.length + " NFTs" : "couldn't read NFTs"} · ${thc == null ? "couldn't read THC" : thc.toLocaleString("en-US") + " THC"}`,
      `Pick prizes at <${SITE}/quiz-prizes/>. GitHub's "Send quiz prizes" job sends ready prizes every 10 minutes.`].join("\n").slice(0, 1900), { ephemeral: true });
  }
  if (o.name === "review") {
    const held = (await D.prepare("SELECT award, prize_name, prize_to_id, flags FROM quiz_awards WHERE status = 'review' ORDER BY updated_at LIMIT 5").all()).results || [];
    if (!held.length) return reply("Nothing is waiting for your review.", { ephemeral: true });
    const a = held[0], flags = J(a.flags, []);
    return reply(`🔎 **${a.prize_name}** for <@${a.prize_to_id}> (${awardLabel(a.award)}):\n${flags.map(f => "• " + f).join("\n")}${held.length > 1 ? `\n\n${held.length - 1} more after this one.` : ""}`.slice(0, 1900),
      { ephemeral: true, components: [row(button("Send it anyway", "qv:ok:" + a.award, 3), button("Give it to the next person", "qv:skip:" + a.award, 4))] });
  }
  if (o.name === "reports") {
    const r = (await D.prepare("SELECT name, note, at, question FROM quiz_reports ORDER BY id DESC LIMIT 10").all()).results || [];
    return reply(r.length ? r.map(x => `• ${t(x.at)} ${x.name}: “${(x.question || "").slice(0, 140)}” · ${x.note || "(no note)"}`).join("\n").slice(0, 1900) : "No reports.", { ephemeral: true });
  }
  return reply("Unknown option.", { ephemeral: true });
}
