/* Tests for the quiz question bank (src/quiz.mjs): only the admin can see or change it, and imports are all-or-nothing. */
import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "../../shared/fake-d1.mjs";
import { db } from "../../shared/schema.mjs";
import { getBank, importBank, saveQuestion, setActive, deleteQuestions } from "../src/quiz.mjs";

const ADMIN = "100000000000000001", OTHER = "222222222222222222";
const H = {
  guard: async req => ({ s: { id: req.headers.get("x-test-user") || ADMIN } }),
  signedIn: async req => H.guard(req),
  json: (req, data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
  body: async req => { try { return await req.json(); } catch (e) { return null; } }
};
const post = (body, user) => new Request("https://auth.bongsleyinstitute.com/x", { method: "POST", headers: { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) }, body: JSON.stringify(body) });
const get = user => new Request("https://auth.bongsleyinstitute.com/quiz/bank", { headers: user ? { "x-test-user": user } : {} });
const out = async r => ({ status: r.status, j: await r.json() });
async function setup() { const env = { DB: fakeD1() }; const D = await db(env); await D.prepare("INSERT INTO bot_state (k, v) VALUES ('admin_id', ?)").bind(ADMIN).run(); return env; }

test("only the admin can see or change the question bank", async () => {
  const env = await setup();
  assert.equal((await getBank(get(OTHER), env, H)).status, 403);
  assert.equal((await importBank(post({ text: "Question: x?\nAnswer: y" }, OTHER), env, H)).status, 403);
  assert.equal((await getBank(get(), env, H)).status, 200);
});

test("the question file imports in full, and a file with mistakes saves nothing", async () => {
  const env = await setup();
  let r = await out(await importBank(post({ text: "Question: Ok?\nAnswer: yes\n\nQuestion: Broken\nType: list\nItem: only one" }), env, H));
  assert.equal(r.status, 400); assert.match(r.j.errors[0], /at least 2 Item lines/);
  assert.equal((await out(await getBank(get(), env, H))).j.questions.length, 0);
  // (the real question file isn't kept in this public repository, so the answers aren't published)
  const file = Array.from({ length: 50 }, (_, n) => n % 5 === 0 ? `Question: List ${n}?\nType: list\nItem: a | aa\nItem: b` : `# note\nQuestion: Q${n}?\nAnswer: A${n} | other\nSource: Hemp Paper`).join("\n\n");
  r = await out(await importBank(post({ text: file }), env, H));
  assert.equal(r.status, 200); assert.ok(r.j.added >= 50, "the starter file has 50+ questions");
  const list = r.j.questions.find(q => q.kind === "list");
  assert.ok(Array.isArray(list.answers.items) && list.answers.items.length >= 2);
  assert.match(r.j.text, /^Question: /);
  // replace swaps the whole bank
  r = await out(await importBank(post({ text: "Question: Only one?\nAnswer: yes", replace: true }), env, H));
  assert.equal(r.j.questions.length, 1);
});

test("edit, turn off and delete questions", async () => {
  const env = await setup();
  let r = await out(await saveQuestion(post({ text: "Question: What is 2 + 2?\nType: number\nAnswer: 4" }), env, H));
  const id = r.j.questions[0].id;
  r = await out(await saveQuestion(post({ id, text: "Question: What is 2 + 3?\nType: number\nAnswer: 5\nSeconds: 45" }), env, H));
  assert.equal(r.j.questions[0].question, "What is 2 + 3?"); assert.equal(r.j.questions[0].seconds, 45); assert.deepEqual(r.j.questions[0].answers.ok, ["5"]);
  r = await out(await setActive(post({ ids: [id], active: false }), env, H)); assert.equal(r.j.questions[0].active, false);
  r = await out(await deleteQuestions(post({ ids: [id] }), env, H)); assert.equal(r.j.questions.length, 0);
  assert.equal((await saveQuestion(post({ text: "Answer: no question" }), env, H)).status, 400);
});

test("prizes for a week: only NFTs in the prize wallet, never promised twice", async () => {
  const { getWeeks, saveWeek } = await import("../src/quiz.mjs");
  const env = await setup();
  const real = globalThis.fetch;
  globalThis.fetch = async url => {
    const id = String(url).split("/").pop();
    const owner = id === "300" ? "someoneelse" : "marklarprize";
    return new Response(JSON.stringify({ success: true, data: { asset_id: id, owner, name: "Card " + id, template: { template_id: "77" } } }), { headers: { "content-type": "application/json" } });
  };
  try {
    let r = await out(await getWeeks(get(), env, H));
    assert.equal(r.status, 200); assert.equal(r.j.weeks.length, 6);
    const [w0, w1] = r.j.weeks;
    assert.equal((await saveWeek(post({ week: w0.key, prizes: ["100"] }, OTHER), env, H)).status, 403);
    r = await out(await saveWeek(post({ week: w0.key, prizes: ["100", "200"], style: "lightning", seconds: 20 }), env, H));
    assert.equal(r.status, 200);
    const saved = r.j.weeks.find(w => w.key === w0.key);
    assert.deepEqual(saved.prizes.map(p => [p.id, p.tpl, p.name]), [["100", 77, "Card 100"], ["200", 77, "Card 200"]]);
    assert.equal(saved.style, "lightning"); assert.equal(saved.seconds, 20);
    // already promised to another week
    r = await out(await saveWeek(post({ week: w1.key, prizes: ["200"] }), env, H));
    assert.equal(r.status, 400); assert.match(r.j.error, /already promised/);
    // not in the prize wallet
    r = await out(await saveWeek(post({ week: w1.key, prizes: ["300"] }), env, H));
    assert.equal(r.status, 400); assert.match(r.j.error, /isn't in marklarprize/);
    // a week in the past can't be changed
    r = await out(await saveWeek(post({ week: "2020-01-02", prizes: [] }), env, H));
    assert.equal(r.status, 400);
    // saving prizes again keeps the week's style
    r = await out(await saveWeek(post({ week: w0.key, prizes: ["100"] }), env, H));
    assert.equal(r.j.weeks.find(w => w.key === w0.key).style, "lightning");
  } finally { globalThis.fetch = real; }
});
