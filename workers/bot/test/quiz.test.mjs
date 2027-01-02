/* Tests for the pop quiz: solo games (/popquiz), scoring, the weekly results (roles, nickname, prizes, THC drawings,
   the checks before prizes), server quiz events (/quizevent) and the prize transfer. */
import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "../../shared/fake-d1.mjs";
import { db } from "../../shared/schema.mjs";
import { parseBank } from "../../shared/quizbank.mjs";
import { handle } from "../src/commands.mjs";
import { runQuiz } from "../src/quiz/engine.mjs";
import { DEFAULTS, saveSettings, windowAt, counts } from "../src/quiz/settings.mjs";
import { split } from "../src/quiz/pick.mjs";
import { scoreSolo, scoreLive } from "../src/quiz/score.mjs";
import { runAwards, standings, pickDunce, pickWinner, DUNCE_NICK } from "../src/quiz/awards.mjs";
import { week, dayKey } from "../src/quiz/time.mjs";
import { CARDS_URL, _resetCards } from "../src/cards.mjs";
import { buildTransfer } from "../src/quiz/chain.mjs";

const ADMIN = "100000000000000001", ME = "111111111111111111", YOU = "222222222222222222", THEM = "333333333333333333";
const env = (extra = {}) => ({ DB: fakeD1(), DISCORD_APP_ID: "999", DISCORD_BOT_TOKEN: "tok", HOME_GUILD_ID: "777", ...extra });
const flake = ms => String((BigInt(ms - 1420070400000) << 22n) + 5n);
let clock = 0;
const now = () => clock, sleep = async ms => { clock += Math.max(0, ms); };

/* ---------- fake Discord and WAX ---------- */
let posts = [], edits = [], hooks = [], roleAdds = [], nicks = [], created = [], calls = [];
const members = { "777": { [ME]: { nick: null }, [YOU]: { nick: "Youngster" }, [THEM]: { nick: "Them" } }, "888": { [ME]: { nick: "MeToo" }, [THEM]: { nick: null } } };
const ASSETS = ["1099511627776", "1099511627777", "1099511627778", "1099511627779"].map((id, n) => ({ asset_id: id, name: ["Gilded Bilbo", "Neon Zong", "Rock", "Slab"][n], template: { template_id: String(500 + n) }, collection: { collection_name: "fadedmonsuta" } }));
const CARDS = { v: 1, asOf: 0, cards: {
  "100": ["I Gotta Rock", "Collab Promos", "Rock", 4, 4.2, 5, "g", 400, 80, 900, "", 0, 0], "200": ["Marble Slab", "Collab Promos", "Marble", 14, 16, 20, "f", 5, 3, 12, "", 0, 0],
  "300": ["Shiny Thing", "Series 1", "Rare", 90, 100, 120, "g", 20, 9, 40, "", 0, 0], "400": ["Rough One", "Series 1", "Rare", 1, 2, 3, "r", 1, 1, 1, "", 0, 0] } };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, init = {}) => {
  url = String(url); const m = init.method || "GET", body = init.body ? JSON.parse(init.body) : null; calls.push(m + " " + url);
  if (url === CARDS_URL) return json(CARDS);
  if (url.includes("/atomicassets/v1/assets?owner=marklarprize")) return json({ success: true, data: ASSETS });
  if (url.endsWith("/v1/chain/get_account")) return body.account_name === "nosuchwallet" ? json({ error: { what: "unknown key" } }, 500) : json({ account_name: body.account_name });
  if (url.endsWith("/v1/chain/get_currency_balance")) return json(["4200.0000 THC"]);
  if (!url.startsWith("https://discord.com/api/v10/")) throw new Error("unexpected fetch " + url);
  const p = url.slice("https://discord.com/api/v10".length);
  let x;
  if ((x = p.match(/^\/webhooks\/999\/([^/]+)\/messages\/@original$/)) && m === "PATCH") { hooks.push({ token: x[1], ...body }); return json({ id: "m" }); }
  if (p === "/guilds/777" && m === "GET") return json({ id: "777", owner_id: ADMIN });
  if ((x = p.match(/^\/channels\/([^/]+)\/messages$/)) && m === "POST") { posts.push({ ch: x[1], ...body }); return json({ id: "msg" + posts.length }); }
  if ((x = p.match(/^\/channels\/([^/]+)\/messages\/([^/]+)$/)) && m === "PATCH") { edits.push({ ch: x[1], id: x[2], ...body }); return json({ id: x[2] }); }
  if (p === "/users/@me/channels") return json({ id: "dm-" + body.recipient_id });
  if ((x = p.match(/^\/guilds\/(\d+)\/roles$/)) && m === "GET") return json(x[1] === "777" ? [{ id: "r-adm", name: "admin" }, { id: "r-med", name: "Meditating Monsuta" }, { id: "r-champ", name: "Trivia Week Champ" }, { id: "r-dunce", name: "Bongsley Dunce Cap" }] : [{ id: "r-x", name: "member" }]);
  if ((x = p.match(/^\/guilds\/(\d+)\/roles$/)) && m === "POST") { created.push({ g: x[1], name: body.name }); return json({ id: "new-" + body.name }); }
  if (p.startsWith("/guilds/777/members?")) return json([{ nick: "Blue", user: { id: "5", username: "bluepenguin", global_name: "Bluepenguin" }, roles: ["r-adm"] }, { nick: null, user: { id: "6", username: "tigretimo" }, roles: ["r-med"] }, { user: { id: "7", username: "random" }, roles: [] }]);
  if ((x = p.match(/^\/guilds\/(\d+)\/members\/(\d+)$/)) && m === "GET") { const mm = (members[x[1]] || {})[x[2]]; return mm ? json({ user: { id: x[2] }, nick: mm.nick }) : json({ message: "Unknown Member" }, 404); }
  if ((x = p.match(/^\/guilds\/(\d+)\/members\/(\d+)$/)) && m === "PATCH") { nicks.push({ g: x[1], u: x[2], nick: body.nick }); return json({}); }
  if ((x = p.match(/^\/guilds\/(\d+)\/members\/(\d+)\/roles\/(.+)$/)) && m === "PUT") { roleAdds.push({ g: x[1], u: x[2], r: x[3] }); return new Response(null, { status: 204 }); }
  return json({ message: "unknown " + m + " " + p }, 404);
};
function reset() { posts = []; edits = []; hooks = []; roleAdds = []; nicks = []; created = []; calls = []; _resetCards(); }
const BANK = `Question: What does THC stand for?
Answer: Tetra Hydrinium Credits | Tetra Hydrinium
Source: Hemp Paper

Question: Name the five phases of a turn.
Type: list
Item: Draw
Item: Plant
Item: Battle
Item: Resolution
Item: End
Source: Hemp Paper

Question: What is the playing field called?
Answer: Smoke Ring
Source: Hemp Paper

Question: What does the Claim Center do?
Type: choice
Answer: Claims pack results, refunds and marketplace money
Wrong: Finds the Discord name behind a wallet
Wrong: Plans flats
Source: The Bongsley Institute

Question: The Bongsley Institute was founded to promote Faded Monsuta.
Type: choice
Answer: True
Wrong: False
Source: The Bongsley Institute`;
async function setup(e, { questions = BANK, servers = [["777", "quiz1", 1, 1], ["888", "quiz2", 1, 1]], settings = {} } = {}) {
  const D = await db(e);
  for (const [g, c, nick, roles] of servers) await D.prepare("INSERT INTO quiz_servers (guild_id, channel_id, global, nick, roles, updated_at) VALUES (?, ?, 1, ?, ?, 0)").bind(g, c, nick, roles).run();
  for (const q of parseBank(questions).questions) await D.prepare("INSERT INTO quiz_questions (scope, kind, question, answers, source, seconds, created_at) VALUES ('bongsley', ?, ?, ?, ?, ?, 0)").bind(q.kind, q.question, JSON.stringify(q.answers), q.source, q.seconds).run();
  await saveSettings(D, { ...DEFAULTS, ...settings });
  await D.prepare("UPDATE quiz_servers SET player_role = guild_id").run();      // everyone may play /popquiz in the test servers
  await D.prepare("INSERT INTO bot_state (k, v) VALUES ('admin_id', ?)").bind(ADMIN).run();
  return D;
}
const who = (id, name, guild = "777", extra = {}) => ({ guild_id: guild, channel_id: "quiz1", member: { nick: name, user: { id, username: name.toLowerCase() }, joined_at: "2026-06-01T00:00:00Z", ...extra } });
let tok = 0;
const click = (e, id, at, u = ME, deps = {}) => handle({ type: 3, id: flake(at), token: "t" + (++tok), data: { custom_id: id }, ...who(u, u === ME ? "Marklar" : "Youngster") }, e, deps);
const submit = (e, id, text, at, u = ME, deps = {}) => handle({ type: 5, id: flake(at), token: "t" + (++tok), data: { custom_id: id, components: [{ type: 1, components: [{ type: 4, custom_id: "a", value: text }] }] }, ...who(u, u === ME ? "Marklar" : "Youngster") }, e, deps);
const slash = (e, name, at, u = ME, options = [], guild = "777", extra = {}) => handle({ type: 2, id: flake(at), token: "t" + (++tok), data: { name, options }, ...who(u, u === ME ? "Marklar" : "Youngster", guild, extra) }, e);
const GOOD = { "What does THC stand for?": "tetra hydrinium credits", "Name the five phases of a turn.": "draw, plant, battle, resolution and end", "What is the playing field called?": "the smoke ring" };
/* answer the game's current question correctly (or with `text`) */
async function answerCurrent(e, D, runId, at, { text, deps = {}, u = ME } = {}) {
  const run = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(runId).first();
  const q = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = ?").bind(runId, run.pos).first();
  if (q.kind === "choice") {
    const choices = JSON.parse(q.choices), right = JSON.parse(q.spec).ok[0];
    const n = text ? choices.findIndex(c => c !== right) : choices.indexOf(right);
    return { q, r: await click(e, `qo:${runId}:${run.pos}:${n}`, at, u, deps) };
  }
  const box = await click(e, `qx:${runId}:${run.pos}`, at - 1500, u);
  assert.equal(box.type, 9, "the answer box opens");
  const answer = text || (q.kind === "price" ? String(JSON.parse(q.spec).value) : GOOD[q.question]);
  return { q, r: await submit(e, `qxm:${runId}:${run.pos}`, answer, at, u, deps) };
}

/* ---------- small pieces ---------- */
test("play windows: every 6 hours from midnight Eastern, daylight saving included", () => {
  const w = windowAt(DEFAULTS, Date.UTC(2026, 11, 31, 12, 0));       // 7 AM Eastern
  assert.equal(new Date(w.start).toISOString(), "2026-12-31T11:00:00.000Z");   // 6 AM
  assert.equal(new Date(w.end).toISOString(), "2026-12-31T17:00:00.000Z");     // 12 PM
  const late = windowAt(DEFAULTS, Date.UTC(2027, 0, 1, 4, 30));       // 11:30 PM Eastern on Dec 31
  assert.equal(new Date(late.start).toISOString(), "2026-12-31T23:00:00.000Z"); assert.equal(new Date(late.end).toISOString(), "2027-01-01T05:00:00.000Z");
  const summer = windowAt(DEFAULTS, Date.UTC(2027, 6, 4, 13, 0));     // 9 AM EDT
  assert.equal(new Date(summer.start).toISOString(), "2027-07-04T10:00:00.000Z");
});
test("a game's mix: 3 price, 2 Hemp Paper, 1 Bongsley per 6", () => {
  assert.deepEqual(split(DEFAULTS.mix, 6), { price: 3, hemp: 2, bongsley: 1 });
  assert.deepEqual(split(DEFAULTS.mix, 12), { price: 6, hemp: 4, bongsley: 2 });
  const five = split(DEFAULTS.mix, 5); assert.equal(five.price + five.hemp + five.bongsley, 5);
  assert.deepEqual(split({ price: 0, hemp: 1, bongsley: 0 }, 4), { hemp: 4 });
});
test("solo scoring: right 2, multiple choice 1, lists per item, price by closeness", () => {
  assert.equal(scoreSolo("text", { ok: ["healers"], no: ["tank"] }, "Healers!").points, 2);
  assert.equal(scoreSolo("text", { ok: ["healers"], no: ["tank"] }, "tanks or healers").points, 0);
  assert.equal(scoreSolo("choice", { ok: ["Plans flats"], wrong: ["x"] }, "Plans flats").points, 1);
  assert.equal(scoreSolo("choice", { ok: ["Plans flats"], wrong: ["x"] }, "x").points, 0);
  assert.deepEqual(scoreSolo("list", { items: [["draw"], ["plant"], ["battle"]] }, "plant draw battle").points, 4);
  assert.equal(scoreSolo("list", { items: [["draw"], ["plant"], ["battle"]] }, "draw").points, 1);
  assert.deepEqual([100, 105, 95, 115, 86, 125, 75, 126, 0].map(g => scoreSolo("price", { value: 100 }, String(g)).points), [3, 3, 3, 2, 2, 1, 1, 0, 0]);
  assert.equal(scoreSolo("price", { value: 100 }, "about 1.2k").points, 0);
  assert.equal(scoreSolo("price", { value: 100 }, "no idea").points, 0);
});
test("event scoring: first right +2, others +1; multiple choice the same; price top 3 get 3, 2, 1", () => {
  const ans = (id, a, at) => ({ discord_id: id, name: id, answer: a, at });
  const t = scoreLive("text", { ok: ["healers"], no: ["tank"] }, [ans("b", "Healers", 2), ans("a", "healer? no, healers", 1), ans("c", "tanks or healers", 3)]);
  assert.deepEqual(t.answers.map(x => [x.discord_id, x.points]), [["a", 2], ["b", 1], ["c", 0]]);
  const c = scoreLive("choice", { ok: ["Plans flats"] }, [ans("a", "Finds wallets", 1), ans("b", "Plans flats", 2), ans("c", "Plans flats", 3)]);
  assert.deepEqual(c.answers.map(x => x.points), [0, 2, 1]);
  const p = scoreLive("price", { value: 16 }, [ans("a", "15", 1), ans("b", "about 16.5 wax", 2), ans("c", "20", 3), ans("d", "16.5", 4), ans("e", "lots", 5)]);
  assert.deepEqual(Object.fromEntries(p.answers.map(x => [x.discord_id, x.points])), { a: 1, b: 3, c: 0, d: 2, e: 0 });
});
test("the winner (fastest time breaks a tie, then random) and the Dunce (most wrong answers, never the winner)", () => {
  const rows = [{ id: "w", pts: 9, time: 100 }, { id: "x", pts: 9, time: 90 }];
  rows.sort((a, b) => b.pts - a.pts || a.time - b.time);
  assert.equal(pickWinner(rows).winner.id, "x"); assert.equal(pickWinner(rows).tied.length, 0);
  const tie = pickWinner([{ id: "a", pts: 5, time: 10 }, { id: "b", pts: 5, time: 10 }, { id: "c", pts: 1, time: 1 }]);
  assert.ok(["a", "b"].includes(tie.winner.id)); assert.equal(tie.tied.length, 2);
  assert.equal(pickWinner([{ id: "a", pts: 0, time: 1 }]).winner, null);
  const d = [{ id: "w", rights: 2, answered: 40, wrongs: 38 }, { id: "x", rights: 6, answered: 12, wrongs: 6 }, { id: "y", rights: 10, answered: 40, wrongs: 30 }, { id: "z", rights: 0, answered: 30, wrongs: 30 }];
  assert.equal(pickDunce(d, "w").id, "z", "the winner is never the Dunce; a tie goes to the lower accuracy");
  assert.ok(counts(4, 6) && !counts(3, 6) && counts(6, 9) && !counts(5, 9), "a game counts with answers to at least 2/3 of it");
});

/* ---------- a solo game ---------- */
test("/popquiz: a private game of 6 picked for you, 45 seconds each, the next question by itself, time's up, share", async () => {
  reset(); const e = env(), D = await setup(e);
  const t0 = Date.UTC(2027, 0, 8, 17, 30);      // Friday 12:30 PM Eastern
  let r = await slash(e, "popquiz", t0);
  assert.equal(r.data.flags, 64, "only the player sees it");
  assert.match(r.data.embeds[0].description, /6 questions · 45 seconds each/);
  assert.equal(r.data.components[0].components[0].custom_id, "qs:go");
  // start
  r = await click(e, "qs:go", t0 + 2000);
  assert.equal(r.type, 7, "the same private message turns into question 1");
  const run = await D.prepare("SELECT * FROM quiz_runs").first();
  assert.equal(run.count, 6); assert.equal(run.seconds, 45); assert.equal(run.pause, 15); assert.equal(run.state, "asking");
  assert.equal(run.win_start, Date.UTC(2027, 0, 8, 17, 0)); assert.equal(run.week, week(t0).key); assert.equal(run.day, "2027-01-08");
  const qs = (await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? ORDER BY pos").bind(run.id).all()).results;
  const topics = qs.reduce((o, q) => (o[q.topic] = (o[q.topic] || 0) + 1, o), {});
  assert.deepEqual(topics, { price: 3, hemp: 2, bongsley: 1 });
  assert.ok(qs.filter(q => q.kind === "price").every(q => [100, 200, 300].includes(q.card_id)), "only Good or Fair prices");
  assert.match(r.data.embeds[0].title, /Question 1 of 6/); assert.match(r.data.embeds[0].description, /Time's up <t:\d+:R>/);
  // the Dunce question has no Deans yet and Deans cache: (none in this bank) · /popquiz again: a game is in progress
  assert.match((await slash(e, "popquiz", t0 + 2500)).data.content, /game in progress/);
  // question 1: answer right; the result shows, and 15 seconds later question 2 appears by itself
  // the bot's "show the next question in 15 seconds" waits on a gate here, so the test decides when the 15 seconds are up
  let later = null, gate = null; const open = () => { const g = gate; gate = null; if (g) g(); };
  const deps = { waitUntil: p => { later = p; }, sleep: ms => new Promise(r => { gate = () => { clock += ms; r(); }; }), now: () => clock };
  clock = t0 + 12000;
  let a = await answerCurrent(e, D, run.id, t0 + 12000, { deps });
  assert.equal(a.r.type, 7); assert.match(a.r.data.embeds[0].title, /Right! \+\d+/);
  assert.match(a.r.data.embeds[0].description, /Next question <t:\d+:R>/);
  assert.equal(a.r.data.components[0].components[0].label, "Next now");
  open(); await later;
  assert.equal(hooks.length, 1, "question 2 shown in the player's message"); assert.match(hooks[0].embeds[0].title, /Question 2 of 6/);
  let cur = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(run.id).first();
  assert.equal(cur.pos, 1); assert.equal(cur.state, "asking"); assert.equal(cur.answered, 1);
  // question 2: answer wrong, then "Next now" skips the pause (and the delayed step does nothing)
  a = await answerCurrent(e, D, run.id, cur.shown_at + 5000, { text: "nope wrong", deps });
  assert.match(a.r.data.embeds[0].title, /Not this time/);
  const nn = await click(e, `qn:${run.id}:2`, cur.shown_at + 7000);
  assert.equal(nn.type, 7); assert.match(nn.data.embeds[0].title, /Question 3 of 6/);
  open(); await later; assert.equal(hooks.length, 1, "nothing shown twice");
  // question 3: nobody answers; the once-a-minute run says time's up at 45 seconds, then shows question 4 after 15
  cur = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(run.id).first();
  clock = cur.shown_at + 10000;
  await runQuiz(e, { left: 44 }, { now, sleep });
  assert.equal(hooks.length, 3); assert.match(hooks[1].embeds[0].title, /Time's up/); assert.match(hooks[2].embeds[0].title, /Question 4 of 6/);
  // a late answer to question 3 doesn't count
  const late = await submit(e, `qxm:${run.id}:2`, "anything", cur.shown_at + 50000);
  assert.match(late.data.content, /time ran out/);
  cur = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(run.id).first();
  assert.equal(cur.asked, 3); assert.equal(cur.answered, 2);
  const q3 = await D.prepare("SELECT * FROM quiz_run_q WHERE run_id = ? AND pos = 2").bind(run.id).first();
  assert.equal(q3.took_ms, 45000); assert.equal(q3.points, 0); assert.equal(q3.answer, null);
  // questions 4-6
  for (let n = 3; n < 6; n++) {
    cur = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(run.id).first();
    a = await answerCurrent(e, D, run.id, cur.shown_at + 4000);
    if (n < 5) await click(e, `qn:${run.id}:${n + 1}`, cur.shown_at + 5000);
  }
  cur = await D.prepare("SELECT * FROM quiz_runs WHERE id = ?").bind(run.id).first();
  assert.equal(cur.state, "done"); assert.equal(cur.asked, 6); assert.equal(cur.rights, 4);
  const fin = a.r.data.embeds[0].fields.find(f => /Game over/.test(f.name));
  assert.match(fin.value, /✅ ❌ ⬛ ✅ ✅ ✅/); assert.match(fin.value, /This week: \d+ points from 1 game on 1 day/);
  assert.match(fin.value, /1,500 THC drawing: 1\/7 days, 1\/10 games/);
  assert.equal(a.r.data.components[0].components[0].label, "Share my result");
  // share: a public message with no answers in it
  const sh = await click(e, `qsh:${run.id}`, cur.finished_at + 2000);
  assert.equal(sh.type, 4); assert.ok(!sh.data.flags, "visible to everyone");
  assert.match(sh.data.content, /\*\*Marklar\*\* scored \*\*\d+ points\*\*/); assert.match(sh.data.content, /✅ ❌ ⬛ ✅ ✅ ✅/);
  assert.match((await click(e, `qsh:${run.id}`, cur.finished_at + 3000)).data.content, /already shared/);
  // the same window: no second game
  r = await slash(e, "popquiz", t0 + 600000);
  assert.match(r.data.embeds[0].description, /You've played this window/); assert.ok(!r.data.components);
  assert.match((await click(e, "qs:go", t0 + 600000)).data.content, /already played this window/);
  // the leaderboard
  const lb = await slash(e, "leaderboard", t0 + 600000, YOU);
  assert.match(lb.data.embeds[0].description, /🥇 Marklar: \*\*\d+\*\* · 1 game · [\d.]+s/);
  // the next window: a new game, with bank questions not seen before where possible
  r = await click(e, "qs:go", Date.UTC(2027, 0, 8, 23, 5));
  assert.equal(r.type, 7);
  const two = (await D.prepare("SELECT question_id FROM quiz_run_q WHERE run_id = (SELECT MAX(id) FROM quiz_runs) AND question_id IS NOT NULL").all()).results.map(x => x.question_id);
  const one = qs.map(q => q.question_id).filter(Boolean);
  assert.ok(two.filter(x => one.includes(x)).length <= 1, "mostly new questions");
  // someone else can't answer my game
  const mine = await D.prepare("SELECT MAX(id) AS id FROM quiz_runs").first();
  assert.match((await click(e, `qx:${mine.id}:0`, Date.UTC(2027, 0, 8, 23, 5, 5), YOU)).data.content, /isn't your game/);
});

test("practice games are admin-only and count nowhere; paused servers and the Institute's pause stop /popquiz", async () => {
  reset(); const e = env(), D = await setup(e);
  const t0 = Date.UTC(2027, 0, 9, 15, 0);
  assert.match((await slash(e, "bongsley", t0, ME, [{ type: 1, name: "test" }])).data.content, /Only The Bongsley Institute's admin/);
  const r = await slash(e, "bongsley", t0, ADMIN, [{ type: 1, name: "test" }]);
  assert.equal(r.data.components[0].components[0].custom_id, "qs:test");
  assert.match((await click(e, "qs:test", t0 + 1000, ME)).data.content, /Only The Bongsley Institute's admin/);
  const g = await click(e, "qs:test", t0 + 1000, ADMIN);
  assert.match(g.data.embeds[0].title, /practice/);
  assert.equal((await D.prepare("SELECT test FROM quiz_runs").first()).test, 1);
  assert.equal((await standings(D, week(t0).key)).length, 0);
  await D.prepare("UPDATE quiz_servers SET paused = 1 WHERE guild_id = '888'").run();
  assert.match((await slash(e, "popquiz", t0, YOU, [], "888")).data.content, /turned off in this server/);
  await slash(e, "bongsley", t0, ADMIN, [{ type: 1, name: "pause" }]);
  assert.match((await slash(e, "popquiz", t0, YOU)).data.content, /paused/);
});

test("/popquiz is only for Manage Server and the server's quiz player role", async () => {
  reset(); const e = env(), D = await setup(e);
  const t0 = Date.UTC(2027, 0, 9, 15, 0);
  await D.prepare("UPDATE quiz_servers SET player_role = 'r-play' WHERE guild_id = '777'").run();
  assert.match((await slash(e, "popquiz", t0, YOU)).data.content, /only for people with the server's quiz player role/);
  assert.match((await click(e, "qs:go", t0, YOU)).data.content, /only for people with the server's quiz player role/);
  assert.equal((await slash(e, "popquiz", t0, YOU, [], "777", { roles: ["r-play"] })).data.components[0].components[0].custom_id, "qs:go");
  assert.equal((await slash(e, "popquiz", t0, THEM, [], "777", { permissions: "32" })).data.components[0].components[0].custom_id, "qs:go", "Manage Server can always play");
  await D.prepare("DELETE FROM quiz_servers WHERE guild_id = '888'").run();
  assert.match((await slash(e, "popquiz", t0, YOU, [], "888")).data.content, /quiz player role/, "a server that isn't set up: Manage Server only");
});

test("/bongsley week makes a week lightning; /bongsley schedule changes the mix", async () => {
  reset(); const e = env(), D = await setup(e);
  const t0 = Date.UTC(2027, 0, 9, 15, 0);
  let r = await slash(e, "bongsley", t0, ADMIN, [{ type: 1, name: "week", options: [{ name: "style", value: "lightning" }, { name: "which", value: "this" }] }]);
  assert.match(r.data.content, /Lightning week.*15s to answer, 10s pause/);
  r = await slash(e, "popquiz", t0, ME);
  assert.match(r.data.embeds[0].description, /Lightning week/); assert.match(r.data.embeds[0].description, /15 seconds each/);
  await click(e, "qs:go", t0 + 1000);
  assert.equal((await D.prepare("SELECT seconds FROM quiz_runs").first()).seconds, 15);
  r = await slash(e, "bongsley", t0, ADMIN, [{ type: 1, name: "schedule", options: [{ name: "price", value: 0 }, { name: "hemp", value: 5 }] }]);
  assert.match(r.data.content, /0 price, 5 Hemp Paper, 1 Bongsley/);
});

/* ---------- the week's results ---------- */
async function playedWeek(D, wk, id, name, { games, days = games, pts, rights, time = 60000 }) {
  for (let n = 0; n < games; n++) {
    const at = wk.start + 3600e3 + (n % days) * 86400e3 + Math.floor(n / days) * 6 * 3600e3 + Number(id.slice(0, 2)) * 60000 * 7;
    await D.prepare(`INSERT INTO quiz_runs (discord_id, name, week, win_start, day, started_at, seconds, pause, count, pos, state, points, time_ms, answered, rights, asked)
        VALUES (?, ?, ?, ?, ?, ?, 45, 15, 6, 5, 'done', ?, ?, 6, ?, 6)`).bind(id, name, wk.key, at, dayKey(at), at, n === 0 ? pts : 0, n === 0 ? time : 0, n === 0 ? rights : 0).run();
  }
}
test("week end: results, roles, the Dunce nickname, chosen prizes to first place, THC drawings", async () => {
  reset(); const e = env(), D = await setup(e);
  const thisWeek = week(Date.UTC(2027, 0, 14, 6, 0)), last = week(thisWeek.start - 1000);
  await playedWeek(D, last, ME, "Marklar", { games: 10, days: 7, pts: 40, rights: 20 });
  await playedWeek(D, last, YOU, "Youngster", { games: 7, pts: 20, rights: 14 });
  await playedWeek(D, last, THEM, "Them", { games: 2, pts: 3, rights: 2 });
  await D.prepare("INSERT INTO quiz_weeks (week, prizes, source, updated_at) VALUES (?, ?, 'admin', 0)").bind(last.key, JSON.stringify([{ id: "1099511627776", tpl: 500, name: "Gilded Bilbo" }, { id: "1099511627777", tpl: 501, name: "Neon Zong" }])).run();
  await D.prepare("INSERT INTO quiz_players (discord_id, prize_wallet, updated_at) VALUES (?, 'marklarxnfts', 0), (?, 'youwallet', 0)").bind(ME, YOU).run();
  // not before the week has settled for 15 minutes
  await runAwards(e, { left: 44 }, thisWeek.start + 60000);
  assert.equal(posts.filter(p => p.embeds && /results/.test(p.embeds[0].title)).length, 0);
  await runAwards(e, { left: 44 }, thisWeek.start + 16 * 60000);
  const results = posts.filter(p => p.embeds && /results/.test(p.embeds[0].title));
  assert.equal(results.length, 2, "announced in both servers");
  const d = results[0].embeds[0].description;
  assert.match(d, /🥇 Marklar: 40 points \(10 games\)/); assert.match(d, /Trivia Week Champ: Marklar/);
  assert.match(d, /Bongsley Dunce Cap: Youngster\*\* \(28 wrong answers\)/);
  assert.match(d, /Prizes: \*\*Gilded Bilbo, Neon Zong\*\* → Marklar/);
  assert.match(d, /1,500 THC drawing: \*\*Marklar\*\*/); assert.match(d, /1,000 THC drawing: \*\*(Youngster|Them)\*\*/);
  assert.ok(roleAdds.some(r => r.g === "777" && r.u === ME && r.r === "r-champ")); assert.ok(roleAdds.some(r => r.g === "777" && r.u === YOU && r.r === "r-dunce"));
  assert.ok(created.some(c => c.g === "888" && c.name === "Trivia Week Champ"), "missing roles are made in other servers");
  assert.ok(nicks.some(n => n.u === YOU && n.nick === DUNCE_NICK));
  // prizes go through the checks, then to GitHub to send (all the NFTs together)
  for (let k = 0; k < 3; k++) await runAwards(e, { left: 44 }, thisWeek.start + (17 + k) * 60000);
  const wk = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(wk.status, "ready"); assert.equal(wk.prize_asset, "1099511627776,1099511627777"); assert.equal(wk.prize_wallet, "marklarxnfts");
  const d1 = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("d1500:" + last.key).first();
  assert.equal(d1.prize_asset, "THC:1500"); assert.equal(d1.prize_to_id, ME); assert.equal(d1.status, "ready");
  const d2 = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("d1000:" + last.key).first();
  assert.notEqual(d2.prize_to_id, ME, "one win each");
  assert.ok(posts.some(p => p.ch === "dm-" + ME && /You won \*\*Gilded Bilbo, Neon Zong\*\*/.test(p.content)));
  assert.ok(posts.some(p => p.ch === "dm-" + ME && /You won \*\*1,500 THC\*\*/.test(p.content)));
  // GitHub sent it: the winner and the admin hear about it
  await D.prepare("UPDATE quiz_awards SET status = 'sent_new', tx = 'abc123' WHERE award = ?").bind("week:" + last.key).run();
  await runAwards(e, { left: 44 }, thisWeek.start + 30 * 60000);
  assert.ok(posts.some(p => p.ch === "dm-" + ME && /was sent to `marklarxnfts`.*abc123/.test(p.content)));
  // this week's prizes: none chosen, so 2 random ones that aren't promised already, and the admin is told
  const cur = await D.prepare("SELECT * FROM quiz_weeks WHERE week = ?").bind(thisWeek.key).first();
  const picked = JSON.parse(cur.prizes).map(p => p.id);
  assert.equal(picked.length, 2); assert.equal(cur.source, "random");
  assert.ok(!picked.includes("1099511627776") && !picked.includes("1099511627777"));
  assert.ok(posts.some(p => p.ch === "dm-" + ADMIN && /picked at random.*template #/.test(p.content)));
  // running again does nothing twice
  const before = posts.filter(p => p.embeds).length; await runAwards(e, { left: 44 }, thisWeek.start + 40 * 60000); assert.equal(posts.filter(p => p.embeds).length, before);
  // a week later the nickname is put back
  members["777"][YOU].nick = DUNCE_NICK; nicks = [];
  await runAwards(e, { left: 44 }, thisWeek.end + 60000);
  assert.ok(nicks.some(n => n.g === "777" && n.u === YOU && n.nick === "Youngster"));
  members["777"][YOU].nick = "Youngster";
});

test("the checks hold a prize for review, and the admin can send it anyway or pass it on", async () => {
  reset(); const e = env(), D = await setup(e);
  const thisWeek = week(Date.UTC(2027, 0, 21, 6, 0)), last = week(thisWeek.start - 1000);
  await playedWeek(D, last, YOU, "Youngster", { games: 7, pts: 30, rights: 14 });
  await playedWeek(D, last, THEM, "Them", { games: 7, pts: 20, rights: 14 });
  await D.prepare("INSERT INTO quiz_weeks (week, prizes, source, updated_at) VALUES (?, ?, 'admin', 0)").bind(last.key, JSON.stringify([{ id: "1099511627778", tpl: 502, name: "Rock" }])).run();
  // Youngster's prize wallet is also linked to another Discord account
  await D.prepare("INSERT INTO quiz_players (discord_id, prize_wallet, updated_at) VALUES (?, 'sharedwallet', 0), (?, 'themwallet', 0)").bind(YOU, THEM).run();
  await D.prepare("INSERT INTO wallets (account, discord_id, source, verified_at, created_at) VALUES ('sharedwallet', '444444444444444444', 'verified', 1, 1)").run();
  for (let k = 0; k < 4; k++) await runAwards(e, { left: 44 }, thisWeek.start + (16 + k) * 60000);
  const a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(a.status, "review"); assert.match(a.flags, /Wallet sharedwallet is also linked to someone else/);
  const dmTo = posts.find(p => p.ch === "dm-" + ADMIN && /Held for your review/.test(p.content || "") && /Rock/.test(p.content));
  assert.ok(dmTo); assert.deepEqual(dmTo.components[0].components.map(c => c.custom_id), ["qv:ok:week:" + last.key, "qv:skip:week:" + last.key]);
  assert.match((await click(e, "qv:skip:week:" + last.key, thisWeek.start + 30 * 60000, ME)).data.content, /Only The Bongsley Institute's admin/);
  const ok = await click(e, "qv:skip:week:" + last.key, thisWeek.start + 30 * 60000, ADMIN);
  assert.match(ok.data.content, /Passing on/);
  await runAwards(e, { left: 44 }, thisWeek.start + 31 * 60000);     // to second place, checked again
  let b = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(b.prize_to_id, THEM); assert.equal(b.status, "check");
  await runAwards(e, { left: 44 }, thisWeek.start + 32 * 60000);
  b = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(b.status, "ready", "nothing found for Them"); assert.equal(b.prize_wallet, "themwallet");
  // "Send it anyway" on a held drawing
  const held = await D.prepare("SELECT award FROM quiz_awards WHERE status = 'review' AND award LIKE 'd1000:%'").first();
  if (held) {
    await click(e, "qv:ok:" + held.award, thisWeek.start + 33 * 60000, ADMIN);
    await runAwards(e, { left: 44 }, thisWeek.start + 34 * 60000);
    assert.equal((await D.prepare("SELECT status FROM quiz_awards WHERE award = ?").bind(held.award).first()).status, "ready");
  }
});

test("a shared wallet gets one drawing entry, and a new Discord account is held for review", async () => {
  reset(); const e = env(), D = await setup(e);
  const thisWeek = week(Date.UTC(2027, 0, 28, 6, 0)), last = week(thisWeek.start - 1000);
  const NEW = flake(thisWeek.start - 5 * 86400e3);        // a Discord account made 5 days ago
  await playedWeek(D, last, YOU, "Youngster", { games: 7, pts: 10, rights: 7 });
  await playedWeek(D, last, THEM, "Them", { games: 7, pts: 9, rights: 7 });
  await playedWeek(D, last, NEW, "Newbie", { games: 7, pts: 50, rights: 20 });
  await D.prepare("INSERT INTO wallets (account, discord_id, source, verified_at, created_at) VALUES ('onewallet', ?, 'verified', 1, 1)").bind(YOU).run();
  await D.prepare("INSERT INTO quiz_players (discord_id, prize_wallet, updated_at) VALUES (?, 'onewallet', 0)").bind(THEM).run();
  await D.prepare("INSERT INTO quiz_weeks (week, prizes, source, updated_at) VALUES (?, ?, 'admin', 0)").bind(last.key, JSON.stringify([{ id: "1099511627779", tpl: 503, name: "Slab" }])).run();
  await runAwards(e, { left: 44 }, thisWeek.start + 16 * 60000);
  const d = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("d1000:" + last.key).first();
  assert.equal(JSON.parse(d.results).entrants, 2, "Youngster and Them share a wallet: one entry between them, plus Newbie");
  for (let k = 0; k < 3; k++) await runAwards(e, { left: 44 }, thisWeek.start + (17 + k) * 60000);
  const w = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(w.prize_to_id, NEW); assert.equal(w.status, "review"); assert.match(w.flags, /only 5 days old/);
});

test("a winner without a wallet has 48 hours, then it goes to second place", async () => {
  reset(); const e = env(), D = await setup(e);
  const thisWeek = week(Date.UTC(2027, 1, 4, 6, 0)), last = week(thisWeek.start - 1000);
  await playedWeek(D, last, YOU, "Youngster", { games: 1, pts: 9, rights: 4 });
  await playedWeek(D, last, ME, "Marklar", { games: 1, pts: 5, rights: 3 });
  await D.prepare("INSERT INTO quiz_weeks (week, prizes, source, updated_at) VALUES (?, ?, 'admin', 0)").bind(last.key, JSON.stringify([{ id: "1099511627777", tpl: 501, name: "Neon Zong" }])).run();
  await D.prepare("INSERT INTO wallets (account, discord_id, source, verified_at, created_at) VALUES ('iqywam', ?, 'verified', 1, 1)").bind(ME).run();
  for (let k = 0; k < 3; k++) await runAwards(e, { left: 44 }, thisWeek.start + (16 + k) * 60000);
  let a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(a.status, "awaiting_wallet"); assert.equal(a.prize_to_id, YOU);
  assert.ok(posts.some(p => p.ch === "dm-" + YOU && /within 48 hours/.test(p.content)));
  await runAwards(e, { left: 44 }, thisWeek.start + 49 * 3600e3);
  await runAwards(e, { left: 44 }, thisWeek.start + 49 * 3600e3 + 60000);
  a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(a.prize_to_id, ME, "second place"); assert.equal(a.prize_wallet, "iqywam", "their verified wallet"); assert.equal(a.status, "ready");
});

test("a daily DM when the prize wallet is low on NFTs or THC", async () => {
  reset(); const e = env(), D = await setup(e);
  await runAwards(e, { left: 44 }, Date.UTC(2027, 0, 12, 18, 0));     // 1 PM Eastern
  const m = posts.find(p => p.ch === "dm-" + ADMIN && /prize wallet \(marklarprize\) has/.test(p.content || ""));
  assert.ok(m); assert.match(m.content, /only 4 NFTs \(under 6\) and only 4,200 THC \(under 5,000\)/);
  const n = posts.length; await runAwards(e, { left: 44 }, Date.UTC(2027, 0, 12, 19, 0)); assert.equal(posts.filter(p => /prize wallet \(marklarprize\)/.test(p.content || "")).length, 1, "once a day");
  assert.ok(posts.length >= n);
});

/* ---------- server quiz events ---------- */
test("/quizevent: owners or the host role, only in that server; multiple choice; own scoreboard", async () => {
  reset(); const e = env(), D = await setup(e, { questions: "Question: Which is a Monsuta class?\nType: choice\nAnswer: Healers\nWrong: Painters\nWrong: Pilots\nSource: Hemp Paper", settings: { mix: { price: 0, hemp: 1, bongsley: 0 } } });
  const t0 = Date.UTC(2027, 0, 10, 20, 0, 10);
  const ev = (u, sub, options = [], extra = {}) => slash(e, "quizevent", t0, u, [{ type: 1, name: sub, options }], "777", extra);
  assert.match((await ev(YOU, "start", [{ name: "questions", value: 1 }])).data.content, /Only people with Manage Server/);
  await D.prepare("UPDATE quiz_servers SET host_role = 'r-host' WHERE guild_id = '777'").run();
  assert.match((await ev(YOU, "start", [{ name: "questions", value: 1 }, { name: "prize", value: true }], { roles: ["r-host"] })).data.content, /only for The Bongsley Institute's own events/);
  const r = await ev(YOU, "start", [{ name: "questions", value: 1 }, { name: "title", value: "Friday quiz" }], { roles: ["r-host"] });
  assert.match(r.data.content, /Friday quiz\*\*: 1 question, one every 60 seconds \(45s to answer\)/);
  assert.match((await ev(ME, "start", [{ name: "questions", value: 1 }], { permissions: "32" })).data.content, /already running here/);
  const s = await D.prepare("SELECT * FROM quiz_sessions").first();
  assert.deepEqual(JSON.parse(s.servers), [{ g: "777", c: "quiz1" }]);
  const round = await D.prepare("SELECT * FROM quiz_rounds").first();
  clock = round.opens_at - 1000; await runQuiz(e, { left: 44 }, { now, sleep, windowMs: 5000 });
  const q = posts.find(p => p.embeds && /Friday quiz/.test(p.embeds[0].title));
  assert.equal(q.ch, "quiz1"); assert.equal(posts.filter(p => p.embeds && /Friday quiz/.test(p.embeds[0].title)).length, 1, "only in this server");
  const buttons = q.components[0].components;
  const right = buttons.findIndex(b => /Healers/.test(b.label)), wrong = buttons.findIndex(b => !/Healers/.test(b.label));
  assert.match((await click(e, `qca:${round.id}:${wrong}`, round.opens_at + 2000, ME)).data.content, /Got it/);
  assert.match((await click(e, `qca:${round.id}:${right}`, round.opens_at + 3000, YOU)).data.content, /Got it: “Healers”/);
  clock = round.opens_at + 30000; await runQuiz(e, { left: 44 }, { now, sleep });
  assert.match(edits[0].embeds[0].title, /Answer: Healers/); assert.match(JSON.stringify(edits[0].embeds[0].fields), /Youngster \(\+2\)/);
  await runAwards(e, { left: 44 }, clock);
  assert.ok(posts.some(p => p.embeds && /Friday quiz · final scores/.test(p.embeds[0].title) && /Winner: Youngster/.test(p.embeds[0].description)));
  assert.equal((await standings(D, week(clock).key)).length, 0, "not on the weekly leaderboard");
});

test("/wallet, /quiz setup, /quiz host and /quiz pause", async () => {
  reset(); const e = env(), D = await db(e);
  const w = v => handle({ type: 2, data: { name: "wallet", options: v ? [{ name: "account", value: v }] : [] }, member: { user: { id: ME } } }, e);
  assert.match((await w("nosuchwallet")).data.content, /no WAX account/);
  assert.match((await w("bad wallet!")).data.content, /isn't a WAX wallet name/);
  assert.match((await w("marklarxnfts")).data.content, /prizes will go to `marklarxnfts`/);
  assert.match((await w()).data.content, /go to: `marklarxnfts`/);
  const q = (name, options = []) => handle({ type: 2, guild_id: "888", data: { name: "quiz", options: [{ type: 1, name, options }] }, member: { user: { id: ME } } }, e);
  assert.match((await q("status")).data.content, /isn't set up/);
  const s = await q("setup", [{ name: "channel", value: "chan9" }, { name: "nickname", value: false }]);
  assert.match(s.data.content, /posted in <#chan9>/); assert.match(s.data.content, /nickname here: off/);
  assert.ok(posts.some(p => p.ch === "chan9" && /weekly results/.test(p.content)));
  assert.match(s.data.content, /only people with Manage Server until you pick a role/);
  assert.match((await q("players", [{ name: "role", value: "r-play" }])).data.content, /<@&r-play> \(and anyone with Manage Server\) can play/);
  assert.match((await q("players", [{ name: "role", value: "888" }])).data.content, /Everyone here can play/);
  assert.match((await q("host", [{ name: "role", value: "r-host" }])).data.content, /<@&r-host> can now start/);
  const row = await D.prepare("SELECT * FROM quiz_servers WHERE guild_id = '888'").first();
  assert.equal(row.nick, 0); assert.equal(row.roles, 1); assert.equal(row.host_role, "r-host");
  await q("pause"); assert.equal((await D.prepare("SELECT paused FROM quiz_servers WHERE guild_id = '888'").first()).paused, 1);
});

/* ---------- signing (runs on GitHub, where the signing library is installed) ---------- */
test("the prize transfer is signed by the limited prize key: several NFTs at once, or THC", async t => {
  let A; try { A = await import("@wharfkit/antelope"); } catch (e) { t.skip("signing library not installed here (it is on GitHub)"); return; }
  const key = A.PrivateKey.generate("K1");
  const info = { chain_id: "1064487b3cd1a897ce03ae5b6a865651747e2e152090f99c1d19d44e01aea5a4", head_block_num: 100, last_irreversible_block_num: 90,
    last_irreversible_block_id: "0000005a" + "ab".repeat(28), head_block_id: "00000064" + "cd".repeat(28), head_block_time: "2026-12-31T12:00:00.000" };
  const envK = { PRIZE_KEY: String(key), PRIZE_ACCOUNT: "marklarprize", PRIZE_PERMISSION: "prize" };
  const check = (tx, account) => {
    const packed = A.PackedTransaction.from(tx.packed), signed = packed.getSignedTransaction(), bare = packed.getTransaction(), act = bare.actions[0];
    assert.equal(String(act.account), account); assert.equal(String(act.name), "transfer");
    assert.deepEqual(act.authorization.map(x => String(x.actor) + "@" + String(x.permission)), ["marklarprize@prize"]);
    assert.equal(String(signed.signatures[0].recoverDigest(bare.signingDigest(info.chain_id))), String(key.toPublic()));
    assert.equal(tx.id, String(bare.id));
  };
  check(await buildTransfer(envK, info, { assets: ["1099511627777", "1099511627778"], to: "marklarxnfts", memo: "prize" }), "atomicassets");
  check(await buildTransfer(envK, info, { quantity: "1500.0000 THC", to: "marklarxnfts", memo: "prize" }), "token.faded");
  await assert.rejects(buildTransfer(envK, info, { asset: "1", to: "Not A Wallet!" }), /bad prize transfer/);
  await assert.rejects(buildTransfer(envK, info, { quantity: "1500 WAX", to: "marklarxnfts" }), /bad prize transfer/);
});
