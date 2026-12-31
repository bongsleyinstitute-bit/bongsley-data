/* Tests for the listing alert settings saved from the site (src/alerts.mjs). */
import test from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "../../shared/fake-d1.mjs";
import { db, LIMITS } from "../../shared/schema.mjs";
import { getAlerts, addAlerts, changeAlerts, removeAlerts, pauseAlerts, saveAlertSettings, testAlert, deleteAlertData, WEBHOOK_RE } from "../src/alerts.mjs";

const ME = "123456789012345678";
// stand-ins for the account service's own helpers: every request here is "signed in" as ME unless it says otherwise
const H = {
  guard: async req => req.headers.get("x-test-user") === "none" ? { res: new Response("{}", { status: 401 }) } : { s: { id: req.headers.get("x-test-user") || ME } },
  signedIn: async req => H.guard(req),
  json: (req, data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
  body: async req => { try { return await req.json(); } catch (e) { return null; } }
};
const post = (body, user) => new Request("https://auth.bongsleyinstitute.com/x", { method: "POST", headers: { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) }, body: JSON.stringify(body) });
const get = user => new Request("https://auth.bongsleyinstitute.com/alerts", { headers: user ? { "x-test-user": user } : {} });
const out = async r => ({ status: r.status, j: await r.json() });
const HOOK = "https://discord.com/api/webhooks/1234567890/abcdefghijklmnopqrstuvwxyz_-0123";
function net() {
  const f = async (url) => {
    url = String(url);
    if (url.endsWith("/atomicassets/v1/collections/alien.worlds")) return new Response(JSON.stringify({ success: true, data: { collection_name: "alien.worlds" } }));
    if (url.endsWith("/atomicassets/v1/schemas/alien.worlds/tool.worlds")) return new Response(JSON.stringify({ success: true, data: { schema_name: "tool.worlds" } }));
    if (url.includes("/atomicassets/v1/")) return new Response(JSON.stringify({ success: false, message: "not found" }), { status: 404 });
    if (url === HOOK) return new Response(JSON.stringify({ id: "1234567890", type: 1 }));
    if (url.startsWith("https://discord.com/api/webhooks/")) return new Response(JSON.stringify({ message: "Unknown Webhook", code: 10015 }), { status: 404 });
    throw new Error("unexpected " + url);
  };
  return f;
}

test("Faded alerts: add cards with a rule, change it, pause some, remove some", async () => {
  const env = { DB: fakeD1() };
  let r = await out(await addAlerts(post({ kind: "faded", templates: [100, 200, 300], type: "pct", value: 80 }), env, H));
  assert.equal(r.status, 200); assert.equal(r.j.added, 3);
  assert.deepEqual(r.j.rules.map(x => [x.template, x.type, x.value]), [[100, "pct", 80], [200, "pct", 80], [300, "pct", 80]]);
  // adding one again updates its rule instead of making a second alert
  r = await out(await addAlerts(post({ kind: "faded", templates: [100], type: "max", value: 4.25 }), env, H));
  assert.equal(r.j.added, 0); assert.equal(r.j.updated, 1); assert.equal(r.j.rules.length, 3);
  assert.deepEqual(r.j.rules.find(x => x.template === 100).type, "max");
  const ids = r.j.rules.map(x => x.id);
  r = await out(await changeAlerts(post({ ids: ids.slice(0, 2), type: "any" }), env, H));
  assert.deepEqual(r.j.rules.map(x => x.type), ["any", "any", "pct"]);
  r = await out(await pauseAlerts(post({ ids: [ids[2]], paused: true }), env, H));
  assert.deepEqual(r.j.rules.map(x => x.paused), [false, false, true]);
  r = await out(await pauseAlerts(post({ paused: true }), env, H));
  assert.equal(r.j.settings.paused, true);
  r = await out(await removeAlerts(post({ ids: [ids[0]] }), env, H));
  assert.equal(r.j.rules.length, 2);
  // nobody can touch someone else's alerts
  r = await out(await removeAlerts(post({ ids: [ids[1]] }, "999999999999999999"), env, H));
  assert.equal(r.j.rules.length, 0);
  assert.equal((await out(await getAlerts(get(), env, H))).j.rules.length, 2);
  r = await out(await removeAlerts(post({ all: true, kind: "faded" }), env, H));
  assert.equal(r.j.rules.length, 0);
});

test("bad input is refused, and the 100-card limit holds", async () => {
  const env = { DB: fakeD1() };
  assert.equal((await addAlerts(post({ kind: "faded", templates: [], type: "any" }), env, H)).status, 400);
  assert.equal((await addAlerts(post({ kind: "faded", templates: [1], type: "max", value: 0 }), env, H)).status, 400);
  assert.equal((await addAlerts(post({ kind: "faded", templates: [1], type: "pct", value: 5000 }), env, H)).status, 400);
  assert.equal((await addAlerts(post({ kind: "faded", templates: ["x"], type: "any" }), env, H)).status, 400);
  assert.equal((await addAlerts(post({ kind: "nope", templates: [1], type: "any" }), env, H)).status, 400);
  assert.equal((await addAlerts(post({ kind: "faded", templates: [1], type: "any" }, "none"), env, H)).status, 401);
  const first = Array.from({ length: LIMITS.faded - 1 }, (_, k) => 1000 + k);
  assert.equal((await addAlerts(post({ kind: "faded", templates: first, type: "any" }), env, H)).status, 200);
  const r = await out(await addAlerts(post({ kind: "faded", templates: [5, 6], type: "any" }), env, H));
  assert.equal(r.status, 400); assert.match(r.j.error, /up to 100 Faded alerts\. You have 99, so you can add 1 more/);
  assert.equal((await addAlerts(post({ kind: "faded", templates: [5], type: "any" }), env, H)).status, 200);
});

test("WAX alerts: the collection and schema must exist; no percent rules; 20 at most", async () => {
  const env = { DB: fakeD1() }, f = net();
  let r = await out(await addAlerts(post({ kind: "wax", collection: "alien.worlds", schema: "tool.worlds", type: "max", value: 2 }), env, H, f));
  assert.equal(r.status, 200); assert.deepEqual(r.j.rules.map(x => [x.collection, x.schema, x.template]), [["alien.worlds", "tool.worlds", null]]);
  r = await out(await addAlerts(post({ kind: "wax", collection: "alien.worlds", templates: [19552, 19553], type: "any" }), env, H, f));
  assert.equal(r.j.rules.length, 3);
  r = await out(await addAlerts(post({ kind: "wax", collection: "nosuchthing1", type: "any" }), env, H, f));
  assert.equal(r.status, 400); assert.match(r.j.error, /no collection called/);
  r = await out(await addAlerts(post({ kind: "wax", collection: "alien.worlds", schema: "nope", type: "any" }), env, H, f));
  assert.match(r.j.error, /no schema called/);
  r = await out(await addAlerts(post({ kind: "wax", collection: "alien.worlds", type: "pct", value: 50 }), env, H, f));
  assert.equal(r.status, 400);
  r = await out(await addAlerts(post({ kind: "wax", collection: "Bad Name!", type: "any" }), env, H, f));
  assert.equal(r.status, 400);
  r = await out(await addAlerts(post({ kind: "wax", collection: "alien.worlds", templates: Array.from({ length: 18 }, (_, k) => k + 1), type: "any" }), env, H, f));
  assert.equal(r.status, 400); assert.match(r.j.error, /up to 20 WAX alerts/);
  // a percent change can't be put on WAX alerts
  const ids = (await out(await getAlerts(get(), env, H))).j.rules.map(x => x.id);
  r = await out(await changeAlerts(post({ ids, type: "pct", value: 90 }), env, H));
  assert.ok(r.j.rules.every(x => x.type !== "pct"));
  const down = async () => { throw new Error("offline"); };
  r = await out(await addAlerts(post({ kind: "wax", collection: "farmersworld", type: "any" }), env, H, down));
  assert.equal(r.status, 503);
});

test("delivery settings: a webhook must be a real Discord webhook; the address is never sent back", async () => {
  const env = { DB: fakeD1() }, f = net();
  let r = await out(await getAlerts(get(), env, H));
  assert.equal(r.j.settings.method, "dm");
  r = await out(await saveAlertSettings(post({ method: "webhook" }), env, H, f));
  assert.equal(r.status, 400); assert.match(r.j.error, /Paste your Discord webhook/);
  r = await out(await saveAlertSettings(post({ method: "webhook", webhook: "https://evil.example.com/api/webhooks/1/abc" }), env, H, f));
  assert.equal(r.status, 400);
  r = await out(await saveAlertSettings(post({ method: "webhook", webhook: "https://discord.com/api/webhooks/999999/deleteddeleteddeleteddeleted" }), env, H, f));
  assert.match(r.j.error, /doesn't exist/);
  r = await out(await saveAlertSettings(post({ method: "webhook", webhook: HOOK }), env, H, f));
  assert.equal(r.status, 200); assert.equal(r.j.settings.method, "webhook"); assert.equal(r.j.settings.webhook, "Webhook …0123");
  assert.ok(!JSON.stringify(r.j).includes("abcdefghij"));
  r = await out(await saveAlertSettings(post({ method: "channel" }), env, H, f));
  assert.equal(r.j.settings.method, "channel"); assert.equal(r.j.settings.webhook, "Webhook …0123");   // kept for later
  r = await out(await saveAlertSettings(post({ method: "dm", webhook: "" }), env, H, f));
  assert.equal(r.j.settings.webhook, "");
  assert.ok(WEBHOOK_RE.test("https://discordapp.com/api/webhooks/1234567890/abcdefghijklmnopqrstuvwxyz".replace("discordapp", "discord")));
});

test("a test message is queued once at a time, and removing everything removes alerts too", async () => {
  const env = { DB: fakeD1() };
  let r = await out(await testAlert(post({}), env, H));
  assert.equal(r.status, 200); assert.equal(r.j.settings.testWaiting, true);
  r = await out(await testAlert(post({}), env, H));
  assert.equal(r.status, 429);
  await addAlerts(post({ kind: "faded", templates: [1, 2], type: "any" }), env, H);
  const D = await db(env);
  await D.batch(deleteAlertData(D, ME));
  for (const t of ["alert_rules", "alert_settings", "notify_queue"]) assert.equal((await D.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n, 0, t);
});
