/* Quiz commands and buttons:
   /leaderboard        this week's (or last week's) cross-server scores
   /wallet             where to send a prize if you win
   /quiz ...           server owners (Manage Server, or anyone they allow in Server Settings → Integrations):
                       setup (channel, leaderboard, nickname, roles), pause, resume, stop, status
   /bongsley ...       the Institute's admin only: status, schedule, pause, resume, event, test, stop, prize, reports
   Buttons: Answer (opens a private answer box), Report this question. */
import { db } from "../../../shared/schema.mjs";
import { reply, update, button, row, linkButton, modal, modalValue, snowflakeTime, dm, discord, budget, SITE } from "../discord.mjs";
import { getSettings, saveSettings, nextSessionTime, createSession, adminId, DEFAULTS } from "./engine.mjs";
import { standings, reservePrize, prizeAssets, CHAMP, DUNCE } from "./awards.mjs";
import { week } from "./time.mjs";
import { fmtW } from "../cards.mjs";

const T = { SUB: 1, STRING: 3, INT: 4, BOOL: 5, USER: 6, CHANNEL: 7 };
const WHERE = { integration_types: [0], contexts: [0] };
export const QUIZ_COMMANDS = [
  { name: "leaderboard", description: "Bongsley pop quiz scores (all servers)", ...WHERE, contexts: [0, 1],
    options: [{ type: T.STRING, name: "week", description: "Which week", choices: [{ name: "This week", value: "this" }, { name: "Last week", value: "last" }] }] },
  { name: "wallet", description: "Where to send a quiz prize if you win", ...WHERE, contexts: [0, 1],
    options: [{ type: T.STRING, name: "account", description: "Your WAX wallet name (leave empty to see yours)", max_length: 12 }] },
  { name: "quiz", description: "Set up the Bongsley pop quiz in this server", ...WHERE, default_member_permissions: "32",
    options: [
      { type: T.SUB, name: "setup", description: "Choose the quiz channel and what's allowed", options: [
        { type: T.CHANNEL, name: "channel", description: "Where questions are posted", required: true, channel_types: [0] },
        { type: T.BOOL, name: "leaderboard", description: "Get the Bongsley pop quizzes and the cross-server leaderboard (default yes)" },
        { type: T.BOOL, name: "nickname", description: "Allow the weekly \"Dunce Cap Wearer\" nickname here (default yes)" },
        { type: T.BOOL, name: "roles", description: `Allow the ${CHAMP} and ${DUNCE} roles here (default yes)` }] },
      { type: T.SUB, name: "pause", description: "Stop posting questions here for now" },
      { type: T.SUB, name: "resume", description: "Start posting questions here again" },
      { type: T.SUB, name: "stop", description: "Turn the quiz off in this server" },
      { type: T.SUB, name: "status", description: "How the quiz is set up here" }] },
  { name: "bongsley", description: "Bongsley Institute admin", ...WHERE, default_member_permissions: "8",
    options: [
      { type: T.SUB, name: "status", description: "Quiz settings, next session, prize wallet" },
      { type: T.SUB, name: "schedule", description: "Change the scheduled sessions", options: [
        { type: T.INT, name: "every", description: "Hours between sessions (1-24)", min_value: 1, max_value: 24 },
        { type: T.INT, name: "first_hour", description: "First session's hour, Eastern (0-23; 0 = midnight)", min_value: 0, max_value: 23 },
        { type: T.INT, name: "questions", description: "Questions per session (1-20)", min_value: 1, max_value: 20 },
        { type: T.INT, name: "seconds", description: "Seconds to answer (15-300)", min_value: 15, max_value: 300 },
        { type: T.INT, name: "pause", description: "Seconds between questions after the answer shows (5-120)", min_value: 5, max_value: 120 },
        { type: T.INT, name: "price_share", description: "Percent of questions that are price guesses (0-100)", min_value: 0, max_value: 100 }] },
      { type: T.SUB, name: "pause", description: "Pause the scheduled sessions (events still run)" },
      { type: T.SUB, name: "resume", description: "Resume the scheduled sessions" },
      { type: T.SUB, name: "event", description: "Run a quiz event now (not on the leaderboard)", options: [
        { type: T.INT, name: "questions", description: "How many questions (1-100)", required: true, min_value: 1, max_value: 100 },
        { type: T.INT, name: "every", description: "Seconds from one question to the next (30-600, default 60)", min_value: 30, max_value: 600 },
        { type: T.INT, name: "answer_time", description: "Seconds to answer (default: every minus 20)", min_value: 15, max_value: 580 },
        { type: T.STRING, name: "where", description: "Which servers (default: this one)", choices: [{ name: "This server", value: "here" }, { name: "All quiz servers", value: "all" }] },
        { type: T.BOOL, name: "prize", description: "Give the winner a random prize from the prize wallet (default yes)" },
        { type: T.STRING, name: "title", description: "A name for the event", max_length: 60 }] },
      { type: T.SUB, name: "test", description: "Ask one question here now (doesn't count anywhere)" },
      { type: T.SUB, name: "stop", description: "Stop any running events" },
      { type: T.SUB, name: "prize", description: "This week's and next week's prizes, and what's in the prize wallet" },
      { type: T.SUB, name: "reports", description: "Recent \"Report this question\" reports" }] }
];

const userOf = i => (i.member && i.member.user) || i.user || {};
const nameOf = i => String((i.member && i.member.nick) || userOf(i).global_name || userOf(i).username || "someone").slice(0, 40);
const sub = i => ((i.data && i.data.options) || [])[0] || {};
const opt = (o, name) => { const x = (o.options || []).find(y => y.name === name); return x ? x.value : undefined; };
const t = ms => `<t:${Math.floor(ms / 1000)}:f>`;
const rel = ms => `<t:${Math.floor(ms / 1000)}:R>`;
const validName = a => typeof a === "string" && /^[a-z1-5.]{1,12}$/.test(a) && !a.endsWith(".");

/* ---------- answering ---------- */
const LABELS = { price: "Your guess in WAX", list: "Name as many as you can", deans: "Name as many as you can", date: "The date", number: "Your answer", text: "Your answer" };
export async function answerButton(i, env) {
  const id = Number(String(i.data.custom_id).split(":")[1]), D = await db(env), now = snowflakeTime(i.id);
  const r = await D.prepare("SELECT id, kind, question, closes_at, opened, revealed FROM quiz_rounds WHERE id = ?").bind(id).first();
  if (!r || !r.opened || r.revealed || now >= r.closes_at) return reply("⏰ Time's up for this question.", { ephemeral: true });
  const mine = await D.prepare("SELECT answer FROM quiz_answers WHERE round_id = ? AND discord_id = ?").bind(id, String(userOf(i).id)).first();
  if (mine) return reply(`You already answered: “${mine.answer}”. Results ${rel(r.closes_at)}.`, { ephemeral: true });
  const q = r.question.replace(/\*\*/g, "");
  return modal("qm:" + id, "Your answer", [{ custom_id: "a", label: LABELS[r.kind] || "Your answer", style: r.kind === "list" || r.kind === "deans" ? 2 : 1, max_length: 300, placeholder: q }]);
}
export async function answerSubmit(i, env) {
  const id = Number(String(i.data.custom_id).split(":")[1]), D = await db(env), at = snowflakeTime(i.id);
  const text = modalValue(i, "a").trim().slice(0, 300);
  const r = await D.prepare("SELECT closes_at, opened, revealed FROM quiz_rounds WHERE id = ?").bind(id).first();
  if (!r || !r.opened || r.revealed || at >= r.closes_at + 1000) return reply("⏰ Sorry, time ran out before your answer arrived.", { ephemeral: true });
  if (!text) return reply("That answer was empty.", { ephemeral: true });
  const res = await D.prepare("INSERT OR IGNORE INTO quiz_answers (round_id, discord_id, guild_id, name, answer, at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, String(userOf(i).id), String(i.guild_id || ""), nameOf(i), text, at).run();
  if (!(res.meta && res.meta.changes)) return reply("You already answered this one.", { ephemeral: true });
  return reply(`✅ Got it: “${text}”. Results ${rel(r.closes_at)}.`, { ephemeral: true });
}
export function reportButton(i) {
  const id = String(i.data.custom_id).split(":")[1];
  return modal("qrm:" + id, "Report this question", [{ custom_id: "why", label: "What's wrong with it?", style: 2, max_length: 500, placeholder: "e.g. the answer is wrong, or another answer should count" }]);
}
export async function reportSubmit(i, env) {
  const id = Number(String(i.data.custom_id).split(":")[1]), D = await db(env), why = modalValue(i, "why").trim().slice(0, 500);
  const r = await D.prepare("SELECT question, answer, kind FROM quiz_rounds WHERE id = ?").bind(id).first();
  if (!r) return reply("That question isn't around any more.", { ephemeral: true });
  await D.prepare("INSERT INTO quiz_reports (round_id, discord_id, name, note, at) VALUES (?, ?, ?, ?, ?)").bind(id, String(userOf(i).id), nameOf(i), why, Date.now()).run();
  const b = budget(6), admin = await adminId(env, D, b);
  if (admin) await dm(env, b, admin, { content: `🚩 **Question report** from ${nameOf(i)}:\n> ${r.question.slice(0, 300)}\n${why ? "Their note: " + why : "(no note)"}\nSee all with \`/bongsley reports\`.` }).catch(() => false);
  return reply("Thanks! The report was sent to The Bongsley Institute.", { ephemeral: true });
}

/* ---------- /leaderboard and /wallet ---------- */
async function verifiedSet(D, ids) {
  if (!ids.length) return new Set();
  const r = await D.prepare(`SELECT DISTINCT discord_id FROM wallets WHERE source = 'verified' AND discord_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
  return new Set((r.results || []).map(x => x.discord_id));
}
export async function leaderboard(i, env) {
  const D = await db(env), now = Date.now(), which = opt({ options: (i.data && i.data.options) || [] }, "week") || "this";
  const wk = which === "last" ? week(week(now).start - 1000) : week(now);
  const rows = await standings(D, "bongsley", wk.key), me = String(userOf(i).id);
  const top = rows.slice(0, 10), v = await verifiedSet(D, top.map(r => r.id));
  const lines = top.map((r, n) => `${["🥇", "🥈", "🥉"][n] || (n + 1) + "."} ${r.name}${v.has(r.id) ? " ✓" : ""}: **${r.pts}** (${r.rights} right, ${r.wrongs} wrong)`);
  const pos = rows.findIndex(r => r.id === me);
  if (pos >= 10) lines.push(`…\n${pos + 1}. you: **${rows[pos].pts}**`);
  const prize = await D.prepare("SELECT prize_name, status FROM quiz_awards WHERE award = ?").bind("week:" + wk.key).first();
  const ends = which === "last" ? "" : `\nThe week ends ${rel(wk.end)}.`;
  return reply("", { embeds: [{ title: `🧠 Bongsley pop quiz · ${which === "last" ? "last week" : "this week"}`, description: (lines.join("\n") || "No scores yet.") + ends +
    (prize && prize.prize_name ? `\n🎁 Prize: **${prize.prize_name}**` : ""), color: 0x9b6bff,
    footer: { text: `✓ = wallet verified at bongsleyinstitute.com/account · Most points wins ${CHAMP}; most wrong answers gets ${DUNCE}` } }] });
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
  const D = await db(env), o = sub(i), g = String(i.guild_id || ""), now = Date.now();
  if (!g) return reply("Use this in a server.", { ephemeral: true });
  const cur = await D.prepare("SELECT * FROM quiz_servers WHERE guild_id = ?").bind(g).first();
  if (o.name === "setup") {
    const ch = String(opt(o, "channel")), lb = opt(o, "leaderboard"), nick = opt(o, "nickname"), roles = opt(o, "roles");
    // check the bot can post there before saving
    const b = budget(3);
    const test = await discord(env, b, `/channels/${ch}/messages`, { method: "POST", body: { content: "🧠 The Bongsley pop quiz will post questions here. Use the **Answer** button on a question to answer privately.", allowed_mentions: { parse: [] } } });
    if (!test.ok) return reply(`I can't post in <#${ch}>. In that channel's settings → Permissions, let my role **View Channel**, **Send Messages** and **Embed Links**, then try again.`, { ephemeral: true });
    await D.prepare(`INSERT INTO quiz_servers (guild_id, channel_id, global, nick, roles, paused, set_by, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT (guild_id) DO UPDATE SET channel_id = excluded.channel_id, global = excluded.global, nick = excluded.nick, roles = excluded.roles, paused = 0, set_by = excluded.set_by, updated_at = excluded.updated_at`)
      .bind(g, ch, lb === false ? 0 : 1, nick === false ? 0 : 1, roles === false ? 0 : 1, String(userOf(i).id), now).run();
    const s = await getSettings(D), next = nextSessionTime(s, now);
    return reply([`✅ Quiz questions will be posted in <#${ch}>.`,
      lb === false ? "This server won't get the Bongsley pop quizzes (events can still be run here)." : `Bongsley pop quizzes: ${s.count} questions every ${s.every} hours. Next one ${next ? rel(next) : "soon"}.`,
      `Weekly "Dunce Cap Wearer" nickname here: ${nick === false ? "off" : "on"} · ${CHAMP} and ${DUNCE} roles here: ${roles === false ? "off" : "on"}.`,
      nick === false && roles === false ? "" : "For nicknames and roles to work, my role needs **Manage Nicknames** and **Manage Roles**, and must sit above the members' roles in Server Settings → Roles. Nobody can change the server owner's nickname.",
      "Want others to manage this? Server Settings → Integrations → Bongsley bot → /quiz."].filter(Boolean).join("\n"), { ephemeral: true });
  }
  if (!cur) return reply("The quiz isn't set up here yet. Use `/quiz setup` first.", { ephemeral: true });
  if (o.name === "pause" || o.name === "resume") {
    await D.prepare("UPDATE quiz_servers SET paused = ?, updated_at = ? WHERE guild_id = ?").bind(o.name === "pause" ? 1 : 0, now, g).run();
    return reply(o.name === "pause" ? "⏸️ Paused: no questions will be posted here until `/quiz resume`." : "▶️ Resumed: questions will be posted here again.", { ephemeral: true });
  }
  if (o.name === "stop") {
    await D.prepare("DELETE FROM quiz_servers WHERE guild_id = ?").bind(g).run();
    return reply("The quiz is turned off in this server. Scores already earned stay on the leaderboard. Use `/quiz setup` to turn it on again.", { ephemeral: true });
  }
  const s = await getSettings(D), next = nextSessionTime(s, now);
  return reply([`Quiz channel: <#${cur.channel_id}>${cur.paused ? " (⏸️ paused)" : ""}`,
    `Bongsley pop quizzes and the cross-server leaderboard: ${cur.global ? "on" : "off"}${cur.global && !s.paused ? ` · next session ${next ? rel(next) : "soon"}` : s.paused ? " · (paused by the Institute)" : ""}`,
    `Dunce nickname: ${cur.nick ? "on" : "off"} · roles: ${cur.roles ? "on" : "off"}`].join("\n"), { ephemeral: true });
}

/* ---------- /bongsley (admin) ---------- */
export async function bongsleyCmd(i, env) {
  const D = await db(env), o = sub(i), now = Date.now(), me = String(userOf(i).id), b = budget(10);
  const admin = await adminId(env, D, b);
  if (!admin || admin !== me) return reply("Only The Bongsley Institute's admin can use this.", { ephemeral: true });
  const s = await getSettings(D);
  const startSoon = () => Math.ceil((now + 5000) / 60000) * 60000 + 5000;   // just after the bot's next once-a-minute run
  if (o.name === "status") {
    const next = s.paused ? null : nextSessionTime(s, now);
    const sv = await D.prepare("SELECT COUNT(*) AS n, SUM(global) AS g FROM quiz_servers").first();
    const qs = await D.prepare("SELECT COUNT(*) AS n FROM quiz_questions WHERE scope = 'bongsley' AND active = 1").first();
    const live = await D.prepare("SELECT id, title, status FROM quiz_sessions WHERE kind = 'event' AND status IN ('planned', 'running')").all();
    return reply([`**Scheduled sessions:** ${s.paused ? "⏸️ paused" : `${s.count} questions every ${s.every} hours from ${s.firstHour}:00 Eastern · next ${next ? t(next) : "?"}`}`,
      `${s.seconds} seconds to answer, ${s.gap}-second pause after each answer · ${Math.round(s.priceShare * 100)}% price guesses`,
      `Servers: ${(sv && sv.n) || 0} (${(sv && sv.g) || 0} on the leaderboard) · questions in the bank: ${(qs && qs.n) || 0}`,
      (live.results || []).length ? "Events running: " + live.results.map(e => `#${e.id} ${e.title || ""} (${e.status})`).join(", ") : "No events running.",
      `Questions are managed at <${SITE}/quiz-questions/>.`].join("\n"), { ephemeral: true });
  }
  if (o.name === "schedule") {
    const n = { ...s };
    for (const [k, key, f] of [["every", "every", x => x], ["first_hour", "firstHour", x => x], ["questions", "count", x => x], ["seconds", "seconds", x => x], ["pause", "gap", x => x], ["price_share", "priceShare", x => x / 100]]) { const v = opt(o, k); if (v !== undefined) n[key] = f(v); }
    await saveSettings(D, n);
    const next = nextSessionTime(n, now);
    return reply(`✅ Scheduled sessions: ${n.count} questions every ${n.every} hours from ${n.firstHour}:00 Eastern, ${n.seconds}s to answer, ${n.gap}s pause, ${Math.round(n.priceShare * 100)}% price guesses. Next: ${next ? t(next) : "?"}`, { ephemeral: true });
  }
  if (o.name === "pause" || o.name === "resume") {
    await saveSettings(D, { ...s, paused: o.name === "pause" });
    return reply(o.name === "pause" ? "⏸️ Scheduled sessions paused (events still run). `/bongsley resume` to start again." : "▶️ Scheduled sessions resumed.", { ephemeral: true });
  }
  if (o.name === "event" || o.name === "test") {
    const g = String(i.guild_id || ""), sv = await D.prepare("SELECT channel_id FROM quiz_servers WHERE guild_id = ?").bind(g).first();
    const here = [{ g, c: sv ? sv.channel_id : String(i.channel_id || (i.channel && i.channel.id) || "") }];
    const count = o.name === "test" ? 1 : opt(o, "questions"), every = o.name === "test" ? 60 : opt(o, "every") || 60;
    const seconds = o.name === "test" ? 40 : opt(o, "answer_time") || Math.max(15, every - 20);
    if (seconds > every - 5) return reply(`The answer time (${seconds}s) has to be at least 5 seconds shorter than the time between questions (${every}s).`, { ephemeral: true });
    const all = o.name === "event" && opt(o, "where") === "all", prize = o.name === "event" && opt(o, "prize") !== false;
    const startsAt = startSoon();
    const sess = await createSession(D, { scope: "event", kind: "event", title: o.name === "test" ? "Test question" : opt(o, "title") || "Bongsley quiz event",
      servers: all ? "global" : here, count, seconds, gap: every - seconds, startsAt, prize: prize ? 1 : 0, by: me }, now);
    let prizeLine = "";
    if (prize) {
      const p = await reservePrize(env, D, b, "event:" + sess.id, now).catch(() => null);
      if (p) { await D.prepare("UPDATE quiz_sessions SET prize_name = ? WHERE id = ?").bind(p.name, sess.id).run(); prizeLine = `\n🎁 Prize: **${p.name}** (#${p.id}).`; }
      else prizeLine = "\n⚠️ No prize: the prize wallet is empty (or couldn't be read), so this event has no prize.";
    }
    return reply(`✅ ${o.name === "test" ? "A test question" : `Event #${sess.id}: ${count} question${count === 1 ? "" : "s"}, one every ${every} seconds (${seconds}s to answer)`} starting ${rel(startsAt)} in ${all ? "every quiz server" : `<#${here[0].c}>`}. It ends about ${rel(sess.endsAt)}.${o.name === "event" ? " It doesn't count on the leaderboard." : ""}${prizeLine}`, { ephemeral: true });
  }
  if (o.name === "stop") {
    const live = ((await D.prepare("SELECT id FROM quiz_sessions WHERE kind = 'event' AND status IN ('planned', 'running')").all()).results || []).map(x => x.id);
    if (!live.length) return reply("No events are running.", { ephemeral: true });
    await D.batch([
      D.prepare("UPDATE quiz_sessions SET status = 'stopped' WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(live)),
      D.prepare("UPDATE quiz_rounds SET opened = 1, revealed = 1, question = '(stopped)' WHERE opened = 0 AND session_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(live))
    ]);
    return reply(`⏹️ Stopped event${live.length === 1 ? "" : "s"} ${live.map(x => "#" + x).join(", ")}. A question that's already open still shows its answer, then the final scores (and any prize) go out.`, { ephemeral: true });
  }
  if (o.name === "prize") {
    const cur = week(now), nx = week(cur.end + 1000);
    const rows = (await D.prepare("SELECT award, prize_name, prize_asset, status, prize_wallet FROM quiz_awards WHERE award IN (?, ?) OR status IN ('awaiting_wallet', 'ready', 'failed')").bind("week:" + cur.key, "week:" + nx.key).all()).results || [];
    const have = await prizeAssets(env, b).catch(() => null);
    return reply([...rows.map(a => `• ${a.award}: ${a.prize_name ? `**${a.prize_name}** (#${a.prize_asset})` : "no prize"} · ${a.status}${a.prize_wallet ? " → " + a.prize_wallet : ""}`),
      have ? `Prize wallet: ${have.length} NFT${have.length === 1 ? "" : "s"}.` : "The prize wallet couldn't be read just now.",
      "Prizes marked ready are sent by GitHub's \"Send quiz prizes\" job (every 10 minutes) with the prize key kept there."].join("\n") || "Nothing yet.", { ephemeral: true });
  }
  if (o.name === "reports") {
    const r = (await D.prepare("SELECT p.name, p.note, p.at, r.question FROM quiz_reports p LEFT JOIN quiz_rounds r ON r.id = p.round_id ORDER BY p.id DESC LIMIT 10").all()).results || [];
    return reply(r.length ? r.map(x => `• ${t(x.at)} ${x.name}: “${(x.question || "").slice(0, 120)}” · ${x.note || "(no note)"}`).join("\n").slice(0, 1900) : "No reports.", { ephemeral: true });
  }
  return reply("Unknown option.", { ephemeral: true });
}
