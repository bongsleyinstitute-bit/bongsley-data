/* Tests for the pop quiz: timing, answering, scoring, the weekly results (roles, nickname, prize) and events. */
import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "../../shared/fake-d1.mjs";
import { db } from "../../shared/schema.mjs";
import { parseBank } from "../../shared/quizbank.mjs";
import { handle } from "../src/commands.mjs";
import { runQuiz, nextSessionTime, DEFAULTS, score, saveSettings, getSettings } from "../src/quiz/engine.mjs";
import { runAwards, standings, pickDunce, DUNCE_NICK } from "../src/quiz/awards.mjs";
import { week } from "../src/quiz/time.mjs";
import { CARDS_URL, _resetCards } from "../src/cards.mjs";
import { buildTransfer } from "../src/quiz/chain.mjs";

const ADMIN = "100000000000000001", ME = "111111111111111111", YOU = "222222222222222222", THEM = "333333333333333333";
const env = (extra = {}) => ({ DB: fakeD1(), DISCORD_APP_ID: "999", DISCORD_BOT_TOKEN: "tok", HOME_GUILD_ID: "777", ...extra });
const flake = ms => String((BigInt(ms - 1420070400000) << 22n) + 5n);
let clock = 0;
const now = () => clock, sleep = async ms => { clock += Math.max(0, ms); };

/* ---------- fake Discord and WAX ---------- */
let posts = [], edits = [], dms = [], roleAdds = [], nicks = [], created = [], calls = [];
const members = { "777": { [ME]: { nick: null }, [YOU]: { nick: "Youngster" }, [THEM]: { nick: "Them" } }, "888": { [ME]: { nick: "MeToo" }, [THEM]: { nick: null } } };
const ASSETS = [{ asset_id: "1099511627776", name: "Gilded Bilbo", collection: { collection_name: "fadedmonsuta" } }, { asset_id: "1099511627777", name: "Neon Zong", collection: { collection_name: "fadedmonsuta" } }];
const CARDS = { v: 1, asOf: 0, cards: { "100": ["I Gotta Rock", "Collab Promos", "Rock", 4, 4.2, 5, "g", 400, 80, 900, "", 0, 0], "200": ["Marble Slab", "Collab Promos", "Marble", 14, 16, 20, "f", 5, 3, 12, "", 0, 0] } };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, init = {}) => {
  url = String(url); const m = init.method || "GET", body = init.body ? JSON.parse(init.body) : null; calls.push(m + " " + url);
  if (url === CARDS_URL) return json(CARDS);
  if (url.includes("/atomicassets/v1/assets?owner=marklarprize")) return json({ success: true, data: ASSETS });
  if (url.endsWith("/v1/chain/get_account")) return body.account_name === "nosuchwallet" ? json({ error: { what: "unknown key" } }, 500) : json({ account_name: body.account_name });
  if (!url.startsWith("https://discord.com/api/v10/")) throw new Error("unexpected fetch " + url);
  const p = url.slice("https://discord.com/api/v10".length);
  let x;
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
function reset() { posts = []; edits = []; dms = []; roleAdds = []; nicks = []; created = []; calls = []; _resetCards(); }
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

Question: Who are the current Deans of The Bongsley Institute?
Type: deans
Roles: admin | Meditating Monsuta`;
async function setup(e, { questions = BANK, servers = [["777", "quiz1", 1, 1], ["888", "quiz2", 1, 1]], settings = {} } = {}) {
  const D = await db(e);
  for (const [g, c, nick, roles] of servers) await D.prepare("INSERT INTO quiz_servers (guild_id, channel_id, global, nick, roles, updated_at) VALUES (?, ?, 1, ?, ?, 0)").bind(g, c, nick, roles).run();
  for (const q of parseBank(questions).questions) await D.prepare("INSERT INTO quiz_questions (scope, kind, question, answers, source, seconds, created_at) VALUES ('bongsley', ?, ?, ?, ?, ?, 0)").bind(q.kind, q.question, JSON.stringify(q.answers), q.source, q.seconds).run();
  await saveSettings(D, { ...DEFAULTS, priceShare: 0, ...settings });
  await D.prepare("INSERT INTO bot_state (k, v) VALUES ('admin_id', ?)").bind(ADMIN).run();
  return D;
}
const member = (id, name, guild = "777") => ({ guild_id: guild, channel_id: "quiz1", member: { nick: name, user: { id, username: name.toLowerCase() } } });
async function answer(e, roundId, who, name, text, at, guild = "777") {
  const btn = await handle({ type: 3, id: flake(at), data: { custom_id: "qa:" + roundId }, ...member(who, name, guild) }, e);
  if (btn.type !== 9) return btn;
  return handle({ type: 5, id: flake(at + 2000), data: { custom_id: "qm:" + roundId, components: [{ type: 1, components: [{ type: 4, custom_id: "a", value: text }] }] }, ...member(who, name, guild) }, e);
}

test("sessions start every 6 hours from midnight Eastern", () => {
  const t = nextSessionTime(DEFAULTS, Date.UTC(2026, 11, 31, 12, 0));       // 7 AM Eastern
  assert.equal(new Date(t).toISOString(), "2026-12-31T17:00:00.000Z");      // 12 PM Eastern
  assert.equal(new Date(nextSessionTime(DEFAULTS, t)).toISOString(), "2026-12-31T23:00:00.000Z");
  assert.equal(new Date(nextSessionTime({ ...DEFAULTS, every: 6, firstHour: 2 }, t)).toISOString(), "2026-12-31T19:00:00.000Z");   // 2 PM
});

test("a session: questions to the second, private answers, reveal with points, 20-second pause", async () => {
  reset(); const e = env(), D = await setup(e, { settings: { count: 2 } });
  const start = Date.UTC(2026, 11, 31, 17, 0, 0);
  clock = start - 60000; await runQuiz(e, { left: 44 }, { now, sleep });        // plans the session
  assert.equal(posts.length, 0);
  clock = start - 3000; const r1 = await runQuiz(e, { left: 44 }, { now, sleep });
  assert.equal(r1.opened, 1); assert.equal(posts.length, 2, "posted in both servers");
  assert.equal(clock, start, "posted at the exact second");
  const q1 = await D.prepare("SELECT * FROM quiz_rounds ORDER BY pos LIMIT 1").first();
  assert.equal(q1.closes_at - q1.opens_at, 90000);
  assert.match(posts[0].embeds[0].description, /Answers close <t:\d+:R>/);
  assert.equal(posts[0].components[0].components[0].custom_id, "qa:" + q1.id);
  // answers
  const kind = q1.kind;
  const good = kind === "list" ? "draw plant battle resolution end" : kind === "deans" ? "blue, tigre" : "tetra hydrinium credits";
  const a1 = await answer(e, q1.id, ME, "Marklar", good, start + 5000);
  assert.equal(a1.data.flags, 64); assert.match(a1.data.content, /Got it/);
  assert.match((await answer(e, q1.id, ME, "Marklar", "again", start + 6000)).data.content, /already answered/);
  await answer(e, q1.id, YOU, "Youngster", good, start + 8000);
  await answer(e, q1.id, THEM, "Them", "no idea", start + 9000, "888");
  assert.match((await answer(e, q1.id, "4444", "Late", good, start + 95000)).data.content, /Time's up/);
  // the next run reveals at 90 s and asks question 2 at 110 s
  clock = start + 60000; const r2 = await runQuiz(e, { left: 44 }, { now, sleep });
  assert.equal(r2.revealed, 1); assert.equal(r2.opened, 1); assert.equal(clock, start + 110000);
  assert.equal(edits.length, 2, "both servers' questions edited into the answer");
  const pts = Object.fromEntries(((await D.prepare("SELECT discord_id, points FROM quiz_answers WHERE round_id = ?").bind(q1.id).all()).results).map(r => [r.discord_id, r.points]));
  if (kind === "text") { assert.deepEqual(pts, { [ME]: 2, [YOU]: 1, [THEM]: 0 }); assert.match(JSON.stringify(edits[0].embeds[0].fields), /First right answer.*Marklar \(\+2\)/); }
  if (kind === "list") assert.deepEqual(pts, { [ME]: 6, [YOU]: 6, [THEM]: 0 });
  if (kind === "deans") assert.deepEqual(pts, { [ME]: 3, [YOU]: 3, [THEM]: 0 });
  assert.equal(edits[0].components[0].components[0].label, "Report this question");
  // leaderboard
  const lb = await handle({ type: 2, data: { name: "leaderboard", options: [] }, member: { user: { id: THEM } } }, e);
  assert.match(lb.data.embeds[0].description, /Marklar: \*\*\d+\*\*/);
});

test("scoring: first right +2, others +1; lists 1 each +1 for all; price top 3 get 3, 2, 1", () => {
  const ans = (id, a, at) => ({ discord_id: id, name: id, answer: a, at });
  const t = score("text", { ok: ["healers"], no: ["tank"] }, [ans("b", "Healers", 2), ans("a", "healer? no, healers", 1), ans("c", "tanks or healers", 3)]);
  assert.deepEqual(t.answers.map(x => [x.discord_id, x.points]), [["a", 2], ["b", 1], ["c", 0]]);
  const l = score("list", { items: [["draw"], ["plant"], ["battle"]] }, [ans("a", "draw, battle", 1), ans("b", "Plant draw BATTLE", 2)]);
  assert.deepEqual(l.answers.map(x => x.points), [2, 4]);
  const p = score("price", { value: 16 }, [ans("a", "15", 1), ans("b", "about 16.5 wax", 2), ans("c", "20", 3), ans("d", "16.5", 4), ans("e", "lots", 5)]);
  assert.deepEqual(Object.fromEntries(p.answers.map(x => [x.discord_id, x.points])), { a: 1, b: 3, c: 0, d: 2, e: 0 }, "16.5 is 0.5 away (the earlier guess wins the tie), 15 is 1 away");
  const p2 = score("price", { value: 16 }, [ans("a", "15", 1), ans("b", "16.5", 2), ans("d", "17", 4)]);
  assert.deepEqual(p2.answers.map(x => x.points), [2, 3, 1]);
  assert.equal(p2.answers.find(x => x.discord_id === "a").right, 1);
});

test("the Dunce: most wrong answers (never the winner), ties by lowest accuracy", () => {
  const rows = [{ id: "w", pts: 9, rights: 5, wrongs: 6, n: 11 }, { id: "x", pts: 2, rights: 2, wrongs: 4, n: 6 }, { id: "y", pts: 1, rights: 0, wrongs: 4, n: 4 }];
  assert.equal(pickDunce(rows, "w").id, "y");
});

test("week end: results in every server, roles and the Dunce nickname, prize handed over", async () => {
  reset(); const e = env(), D = await setup(e);
  const thisWeek = week(Date.UTC(2027, 0, 7, 6, 0)), last = week(thisWeek.start - 1000);
  // last week's answers: ME wins, THEM is the Dunce, YOU in between
  await D.prepare("INSERT INTO quiz_sessions (id, scope, kind, servers, count, seconds, gap, starts_at, status, created_at) VALUES (1, 'bongsley', 'scheduled', '\"global\"', 3, 90, 20, ?, 'done', 0)").bind(last.start + 3600e3).run();
  for (const [id, kind] of [[1, "text"], [2, "text"], [3, "price"]]) await D.prepare("INSERT INTO quiz_rounds (id, session_id, pos, scope, kind, question, opens_at, closes_at, opened, revealed, week) VALUES (?, 1, ?, 'bongsley', ?, 'q', 0, 0, 1, 1, ?)").bind(id, id - 1, kind, last.key).run();
  const add = (r, u, name, p, right) => D.prepare("INSERT INTO quiz_answers (round_id, discord_id, name, answer, at, points, right) VALUES (?, ?, ?, 'x', 0, ?, ?)").bind(r, u, name, p, right).run();
  await add(1, ME, "Marklar", 2, 1); await add(2, ME, "Marklar", 2, 1); await add(3, ME, "Marklar", 3, 1);
  await add(1, YOU, "Youngster", 1, 1); await add(2, YOU, "Youngster", 0, 0);
  await add(1, THEM, "Them", 0, 0); await add(2, THEM, "Them", 0, 0); await add(3, THEM, "Them", 0, null);
  await D.prepare("INSERT INTO quiz_awards (award, prize_asset, prize_name, status) VALUES (?, '1099511627777', 'Neon Zong', 'picked')").bind("week:" + last.key).run();
  await D.prepare("INSERT INTO quiz_players (discord_id, prize_wallet, updated_at) VALUES (?, 'marklarxnfts', 0)").bind(ME).run();
  await runAwards(e, { left: 44 }, thisWeek.start + 600000);
  const results = posts.filter(p => p.embeds && /results/.test(p.embeds[0].title));
  assert.equal(results.length, 2, "announced in both servers");
  assert.match(results[0].embeds[0].description, /Trivia Week Champ: Marklar/); assert.match(results[0].embeds[0].description, /Bongsley Dunce Cap: Them\*\* \(2 wrong/);
  assert.ok(roleAdds.some(r => r.g === "777" && r.u === ME && r.r === "r-champ")); assert.ok(roleAdds.some(r => r.g === "777" && r.u === THEM && r.r === "r-dunce"));
  assert.ok(created.some(c => c.g === "888" && c.name === "Trivia Week Champ"), "missing roles are made in other servers");
  assert.ok(nicks.some(n => n.u === THEM && n.nick === DUNCE_NICK));
  const nk = await D.prepare("SELECT * FROM quiz_nicks WHERE discord_id = ? AND guild_id = '777'").bind(THEM).first();
  assert.equal(nk.old_nick, "Them"); assert.equal(nk.until, thisWeek.end);
  // the prize is marked ready for GitHub to send, and the winner is told
  let a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(a.status, "ready"); assert.equal(a.prize_wallet, "marklarxnfts");
  assert.ok(posts.some(p => p.ch === "dm-" + ME && /You won \*\*Neon Zong\*\*.*being sent to `marklarxnfts`/.test(p.content)));
  // GitHub sent it: the bot tells the winner and the admin
  await D.prepare("UPDATE quiz_awards SET status = 'sent_new', tx = 'abc123' WHERE award = ?").bind("week:" + last.key).run();
  await runAwards(e, { left: 44 }, thisWeek.start + 650000);
  assert.ok(posts.some(p => p.ch === "dm-" + ME && /was sent to `marklarxnfts`.*abc123/.test(p.content)));
  assert.ok(posts.some(p => p.ch === "dm-" + ADMIN && /Prize sent: \*\*Neon Zong\*\*/.test(p.content)));
  a = await D.prepare("SELECT status FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first(); assert.equal(a.status, "sent");
  // this week's prize was picked (not the one already promised) and the admin told
  const cur = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + thisWeek.key).first();
  assert.equal(cur.status, "picked"); assert.equal(cur.prize_asset, "1099511627776");
  // running again does nothing twice
  const before = posts.length; await runAwards(e, { left: 44 }, thisWeek.start + 700000); assert.equal(posts.length, before);
  // a week later the nickname is put back
  members["777"][THEM].nick = DUNCE_NICK; nicks = [];
  await runAwards(e, { left: 44 }, thisWeek.end + 60000);
  assert.ok(nicks.some(n => n.g === "777" && n.u === THEM && n.nick === "Them"));
  members["777"][THEM].nick = "Them";
});

test("a winner without a wallet has 48 hours, then it goes to second place", async () => {
  reset(); const e = env(), D = await setup(e);
  const thisWeek = week(Date.UTC(2027, 0, 14, 6, 0)), last = week(thisWeek.start - 1000);
  await D.prepare("INSERT INTO quiz_rounds (id, session_id, pos, scope, kind, question, opens_at, closes_at, opened, revealed, week) VALUES (1, 1, 0, 'bongsley', 'text', 'q', 0, 0, 1, 1, ?)").bind(last.key).run();
  await D.prepare("INSERT INTO quiz_answers (round_id, discord_id, name, answer, at, points, right) VALUES (1, ?, 'Youngster', 'x', 0, 2, 1), (1, ?, 'Marklar', 'x', 1, 1, 1)").bind(YOU, ME).run();
  await D.prepare("INSERT INTO quiz_awards (award, prize_asset, prize_name, status) VALUES (?, '1099511627777', 'Neon Zong', 'picked')").bind("week:" + last.key).run();
  await D.prepare("INSERT INTO wallets (account, discord_id, source, verified_at, created_at) VALUES ('iqywam', ?, 'verified', 1, 1)").bind(ME).run();
  await runAwards(e, { left: 44 }, thisWeek.start + 60000);
  let a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(a.status, "awaiting_wallet"); assert.equal(a.prize_to_id, YOU);
  assert.ok(posts.some(p => p.ch === "dm-" + YOU && /within 48 hours/.test(p.content)));
  await runAwards(e, { left: 44 }, thisWeek.start + 49 * 3600e3);
  a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("week:" + last.key).first();
  assert.equal(a.prize_to_id, ME, "second place"); assert.equal(a.prize_wallet, "iqywam", "their verified wallet");
});

test("/bongsley is admin-only; an event runs off the leaderboard and its winner gets a prize", async () => {
  reset(); const e = env(), D = await setup(e, { questions: "Question: What does THC stand for?\nAnswer: Tetra Hydrinium Credits\n\nQuestion: What is the playing field called?\nAnswer: Smoke Ring" });
  const ev = (who, options) => handle({ type: 2, guild_id: "777", channel_id: "quiz1", data: { name: "bongsley", options: [{ type: 1, name: "event", options }] }, member: { user: { id: who } } }, e);
  assert.match((await ev(ME, [{ name: "questions", value: 2 }])).data.content, /Only The Bongsley Institute's admin/);
  const r = await ev(ADMIN, [{ name: "questions", value: 2 }, { name: "every", value: 60 }, { name: "title", value: "New Year quiz" }]);
  assert.match(r.data.content, /Event #\d+: 2 questions, one every 60 seconds \(40s to answer\)/); assert.match(r.data.content, /Prize: \*\*/);
  const s = await D.prepare("SELECT * FROM quiz_sessions WHERE kind = 'event'").first();
  assert.equal(s.scope, "event:" + s.id); assert.equal(s.gap, 20);
  const rounds = (await D.prepare("SELECT * FROM quiz_rounds WHERE session_id = ? ORDER BY pos").bind(s.id).all()).results;
  clock = rounds[0].opens_at - 1000; await runQuiz(e, { left: 44 }, { now, sleep, windowMs: 5000 });
  assert.equal(posts.filter(p => p.embeds && /New Year quiz/.test(p.embeds[0].title)).length, 1, "only in this server");
  assert.match(posts.at(-1).embeds[0].footer.text, /event scoreboard · prize:/);
  const q = await D.prepare("SELECT * FROM quiz_rounds WHERE id = ?").bind(rounds[0].id).first();
  const got = await answer(e, q.id, YOU, "Youngster", q.question.includes("THC") ? "tetra hydrinium credits" : "smoke ring", q.opens_at + 3000);
  assert.match(got.data.content, /Got it/);
  await D.prepare("INSERT INTO quiz_players (discord_id, prize_wallet, updated_at) VALUES (?, 'youwallet', 0)").bind(YOU).run();
  clock = rounds[0].opens_at + 50000; await runQuiz(e, { left: 44 }, { now, sleep });       // reveal 1, ask 2
  clock = rounds[1].opens_at + 50000; await runQuiz(e, { left: 44 }, { now, sleep });       // reveal 2
  assert.equal((await D.prepare("SELECT status FROM quiz_sessions WHERE id = ?").bind(s.id).first()).status, "done");
  await runAwards(e, { left: 44 }, clock);
  assert.ok(posts.some(p => p.embeds && /New Year quiz · final scores/.test(p.embeds[0].title) && /Youngster/.test(p.embeds[0].description)));
  const a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("event:" + s.id).first();
  assert.equal(a.prize_to_id, YOU); assert.equal(a.prize_wallet, "youwallet");
  // it didn't touch the weekly leaderboard
  assert.equal((await standings(D, "bongsley", week(clock).key)).length, 0);
});

test("/wallet, /quiz setup and /quiz pause", async () => {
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
  assert.ok(posts.some(p => p.ch === "chan9" && /will post questions here/.test(p.content)));
  const row = await D.prepare("SELECT * FROM quiz_servers WHERE guild_id = '888'").first();
  assert.equal(row.nick, 0); assert.equal(row.roles, 1); assert.equal(row.global, 1);
  await q("pause"); assert.equal((await D.prepare("SELECT paused FROM quiz_servers WHERE guild_id = '888'").first()).paused, 1);
});

test("the prize transfer is signed by the limited prize key, for one NFT only", async t => {
  const t0 = performance.now();
  let A; try { A = await import("@wharfkit/antelope"); } catch (e) { t.skip("signing library not installed here (it is on GitHub)"); return; }
  console.log("loading the signing library:", (performance.now() - t0).toFixed(1), "ms");
  const key = A.PrivateKey.generate("K1");
  const info = { chain_id: "1064487b3cd1a897ce03ae5b6a865651747e2e152090f99c1d19d44e01aea5a4", head_block_num: 100, last_irreversible_block_num: 90,
    last_irreversible_block_id: "0000005a" + "ab".repeat(28), head_block_id: "00000064" + "cd".repeat(28), head_block_time: "2026-12-31T12:00:00.000" };
  const started = performance.now();
  const tx = await buildTransfer({ PRIZE_KEY: String(key), PRIZE_ACCOUNT: "marklarprize", PRIZE_PERMISSION: "prize" }, info, { asset: "1099511627777", to: "marklarxnfts", memo: "prize" });
  const ms = performance.now() - started;
  const packed = A.PackedTransaction.from(tx.packed), signed = packed.getSignedTransaction(), bare = packed.getTransaction();
  const act = bare.actions[0];
  assert.equal(String(act.account), "atomicassets"); assert.equal(String(act.name), "transfer");
  assert.deepEqual(act.authorization.map(x => String(x.actor) + "@" + String(x.permission)), ["marklarprize@prize"]);
  const pub = signed.signatures[0].recoverDigest(bare.signingDigest(info.chain_id));
  assert.equal(tx.id, String(bare.id));
  assert.equal(String(pub), String(key.toPublic()));
  await assert.rejects(buildTransfer({ PRIZE_KEY: String(key) }, info, { asset: "1", to: "Not A Wallet!" }), /bad prize transfer/);
  const t2 = performance.now();
  for (let k = 0; k < 5; k++) await buildTransfer({ PRIZE_KEY: String(key) }, info, { asset: "1099511627777", to: "marklarxnfts", memo: "prize " + k });
  console.log("first signing (with loading the library):", ms.toFixed(1), "ms; after that:", ((performance.now() - t2) / 5).toFixed(1), "ms each");
});
