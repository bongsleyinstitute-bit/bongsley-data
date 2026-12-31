/* Tests for the account service. Run by the GitHub workflow before every deploy:
   node --experimental-sqlite --test test/                                          */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrivateKey, Checksum256, TimePointSec, Authority } from "@wharfkit/antelope";
import { IdentityProof } from "@wharfkit/signing-request";
import worker from "../src/index.mjs";
import { verifyProof, recoverKey, WAX_CHAIN_ID } from "../src/verify.mjs";
import { fakeD1, fakeKV, fakeNet, req, SITE } from "./helpers.mjs";

const key = PrivateKey.generate("K1"), other = PrivateKey.generate("K1");
const perms = (pub, extra = {}) => ({
  account_name: "x", permissions: [
    { perm_name: "owner", parent: "", required_auth: { threshold: 1, keys: [{ key: pub, weight: 1 }], accounts: [], waits: [] } },
    { perm_name: "active", parent: "owner", required_auth: { threshold: 1, keys: [{ key: pub, weight: 1 }], accounts: [], waits: [] }, ...extra }
  ]
});
const ACCOUNTS = {
  "marklarxnfts": perms(String(key.toPublic())),
  "georgecarlin": perms(key.toPublic().toLegacyString()),        // older "EOS…" key format
  "someoneelse1": perms(String(other.toPublic())),
  "highthresh12": { permissions: [{ perm_name: "active", required_auth: { threshold: 2, keys: [{ key: String(key.toPublic()), weight: 1 }], accounts: [], waits: [] } }] }
};

function makeProof({ actor = "marklarxnfts", permission = "active", scope = "bongsley", chainId = WAX_CHAIN_ID, expiresIn = 60000, signer = key } = {}) {
  const base = { chainId, scope, expiration: TimePointSec.fromMilliseconds(Math.floor((Date.now() + expiresIn) / 1000) * 1000), signer: { actor, permission } };
  const draft = IdentityProof.from({ ...base, signature: signer.signDigest(Checksum256.from(new Uint8Array(32))) });
  const signature = signer.signDigest(draft.transaction.signingDigest(Checksum256.from(chainId)));
  return String(IdentityProof.from({ ...base, signature }));
}

function setup() {
  const env = { DB: fakeD1(), SESSIONS: fakeKV(), DISCORD_CLIENT_ID: "cid", DISCORD_CLIENT_SECRET: "secret" };
  const net = fakeNet(ACCOUNTS); globalThis.fetch = net;
  return { env, net, call: r => worker.fetch(r, env, {}) };
}
async function signIn(t, id = "123456789012345678") {
  t.net.discordId = id;
  const go = await t.call(req("/login?return=" + encodeURIComponent(SITE + "/account/")));
  assert.equal(go.status, 302);
  const state = new URL(go.headers.get("location")).searchParams.get("state");
  const back = await t.call(req(`/callback?state=${state}&code=abc`));
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), SITE + "/account/#signedin");
  const cookie = back.headers.get("set-cookie").split(";")[0];
  assert.match(cookie, /^bsid=[a-f0-9]{64}$/);
  return cookie;
}
const j = async r => ({ status: r.status, body: await r.json() });
async function link(t, cookie, proofOpts = {}, extra = {}) {
  const c = await j(await t.call(req("/wallet/challenge", { method: "POST", cookie })));
  assert.equal(c.status, 200); assert.match(c.body.nonce, /^[a-z1-5]{12}$/);
  const proof = typeof proofOpts === "string" ? proofOpts : makeProof(proofOpts.useNonce ? { ...proofOpts, scope: c.body.nonce } : proofOpts);
  return j(await t.call(req("/wallet/link", { method: "POST", cookie, body: { proof, nonce: extra.nonce || c.body.nonce, ...(extra.listed !== undefined ? { listed: extra.listed } : {}) } })));
}

/* ---------- proof checks on their own ---------- */
test("a good proof is accepted (new and old key formats, Anchor and Cloud Wallet scope)", async () => {
  const f = fakeNet(ACCOUNTS);
  assert.equal((await verifyProof(makeProof(), "zzzzzzzzzzzz", { fetch: f })).account, "marklarxnfts");
  assert.equal((await verifyProof(makeProof({ actor: "georgecarlin" }), "zzzzzzzzzzzz", { fetch: f })).account, "georgecarlin");
  assert.equal((await verifyProof(makeProof({ scope: "abcde12345ab" }), "abcde12345ab", { fetch: f })).account, "marklarxnfts");
});
test("bad proofs are refused", async () => {
  const f = fakeNet(ACCOUNTS), n = "zzzzzzzzzzzz";
  await assert.rejects(verifyProof(makeProof({ actor: "someoneelse1" }), n, { fetch: f }), /doesn't match that wallet's keys/);
  await assert.rejects(verifyProof(makeProof({ scope: "evilsite" }), n, { fetch: f }), /wasn't made for this site/);
  await assert.rejects(verifyProof(makeProof({ chainId: "aca376f206b8fc25a6ed44dbdc66547c36c6c33e3a119ffbeaef943642f0e906" }), n, { fetch: f }), /different blockchain/);
  await assert.rejects(verifyProof(makeProof({ expiresIn: -10 * 60000 }), n, { fetch: f }), /expired/);
  await assert.rejects(verifyProof(makeProof({ expiresIn: 3 * 86400000 }), n, { fetch: f }), /time is invalid/);
  await assert.rejects(verifyProof(makeProof({ actor: "nosuchacct11" }), n, { fetch: f }), /doesn't exist/);
  await assert.rejects(verifyProof(makeProof({ permission: "trade" }), n, { fetch: f }), /doesn't have the permission/);
  await assert.rejects(verifyProof(makeProof({ actor: "highthresh12" }), n, { fetch: f }), /doesn't match/);
  await assert.rejects(verifyProof("EOSIO notaproof", n, { fetch: f }), /couldn't be read/);
  f.waxDown = true;
  await assert.rejects(verifyProof(makeProof(), n, { fetch: f }), /Couldn't reach WAX/);
});

/* ---------- the whole service ---------- */
test("signed-out and wrong-site requests are refused", async () => {
  const t = setup();
  assert.equal((await t.call(req("/me"))).status, 401);
  assert.equal((await t.call(req("/me", { origin: "https://evil.example" }))).status, 403);
  assert.equal((await t.call(req("/wallet/challenge", { method: "POST" }))).status, 401);
  assert.equal((await t.call(req("/traders", { origin: null }))).status, 403);
  assert.equal((await t.call(req("/nope"))).status, 404);
});

test("sign in, link a wallet, join the list, show on /traders, unlink, delete", async () => {
  const t = setup(); t.net.discordId; const cookie = await signIn(t);
  let me = await j(await t.call(req("/me", { cookie })));
  assert.equal(me.status, 200); assert.equal(me.body.user.username, "Marklar"); assert.deepEqual(me.body.wallets, []); assert.equal(me.body.listed, false);

  const r = await link(t, cookie, {}, { listed: true });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.account, "marklarxnfts"); assert.equal(r.body.listed, true);
  assert.deepEqual(r.body.wallets.map(w => [w.account, w.verified, w.public]), [["marklarxnfts", true, true]]);

  const r2 = await link(t, cookie, { actor: "georgecarlin", useNonce: true });   // Cloud Wallet style (code as scope)
  assert.equal(r2.status, 200, JSON.stringify(r2.body)); assert.equal(r2.body.wallets.length, 2);

  let list = await j(await t.call(req("/traders")));
  assert.deepEqual(list.body.traders, [{ name: "Marklar", wallets: [{ account: "georgecarlin", verified: true, source: "verified" }, { account: "marklarxnfts", verified: true, source: "verified" }] }]);
  assert.equal(JSON.stringify(list.body).includes("123456789012345678"), false, "Discord IDs must not be shown");

  await j(await t.call(req("/listing", { method: "POST", cookie, body: { listed: false } })));
  list = await j(await t.call(req("/traders")));
  assert.deepEqual(list.body.traders, []);

  const u = await j(await t.call(req("/wallet/unlink", { method: "POST", cookie, body: { account: "georgecarlin" } })));
  assert.deepEqual(u.body.wallets.map(w => w.account), ["marklarxnfts"]);

  const d = await t.call(req("/account/delete", { method: "POST", cookie }));
  assert.equal(d.status, 200);
  assert.equal((await t.call(req("/me", { cookie }))).status, 401);
  assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM wallets").first()).n, 0);
  assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM users").first()).n, 0);
});

test("linking refuses a proof for someone else's wallet, a reused proof, and a stolen code", async () => {
  const t = setup(); const cookie = await signIn(t);
  let r = await link(t, cookie, { actor: "someoneelse1" });          // signed with a key that isn't that wallet's
  assert.equal(r.status, 400); assert.match(r.body.error, /doesn't match/);

  const proof = makeProof();
  r = await link(t, cookie, proof); assert.equal(r.status, 200);
  r = await link(t, cookie, proof); assert.equal(r.status, 400); assert.match(r.body.error, /already used/);

  r = await link(t, cookie, {}, { nonce: "aaaaaaaaaaaa" }); assert.equal(r.status, 400); assert.match(r.body.error, /timed out/);

  // a second person can't use the first person's code
  const c1 = await j(await t.call(req("/wallet/challenge", { method: "POST", cookie })));
  const cookie2 = await signIn(t, "999999999999999999");
  r = await j(await t.call(req("/wallet/link", { method: "POST", cookie: cookie2, body: { proof: makeProof(), nonce: c1.body.nonce } })));
  assert.equal(r.status, 400); assert.match(r.body.error, /timed out/);
});

test("a wallet proven by a second person moves to them", async () => {
  const t = setup(); const a = await signIn(t, "111111111111111111");
  assert.equal((await link(t, a)).status, 200);
  const b = await signIn(t, "222222222222222222");
  assert.equal((await link(t, b, { expiresIn: 90000 })).status, 200);   // a fresh proof (same-second proofs are identical)
  const owner = await t.env.DB.prepare("SELECT discord_id FROM wallets WHERE account = 'marklarxnfts'").first();
  assert.equal(owner.discord_id, "222222222222222222");
});

test("safety record still saves, and log out works", async () => {
  const t = setup(); const cookie = await signIn(t);
  const s = await j(await t.call(req("/safety", { method: "POST", cookie, body: { v: 1, passedAt: Date.now(), every: "1m" } })));
  assert.equal(s.body.ok, true);
  const me = await j(await t.call(req("/me", { cookie })));
  assert.equal(me.body.safety.every, "1m");
  const out = await t.call(req("/logout", { method: "POST", cookie }));
  assert.equal(out.status, 200);
  assert.equal((await t.call(req("/me", { cookie }))).status, 401);
});

test("the sign-in return address can only be this site", async () => {
  const t = setup();
  const go = await t.call(req("/login?return=" + encodeURIComponent("https://evil.example/steal")));
  const state = new URL(go.headers.get("location")).searchParams.get("state");
  const back = await t.call(req(`/callback?state=${state}&code=abc`));
  assert.equal(back.headers.get("location"), "https://bongsleyinstitute.com/account/#signedin");
});

test("checking a proof needs well under Cloudflare's free-plan 10 ms of computing", () => {
  const p = makeProof(), acct = ACCOUNTS.marklarxnfts.permissions[1].required_auth, N = 30;
  const once = () => { const proof = IdentityProof.from(p); const k = recoverKey(proof); return Authority.from(acct).hasPermission(k); };
  assert.equal(once(), true);
  const t0 = process.cpuUsage(); for (let i = 0; i < N; i++) once(); const u = process.cpuUsage(t0);
  const ms = (u.user + u.system) / 1000 / N;
  console.log(`# computing time per proof check (without network): ${ms.toFixed(2)} ms`);
  assert.ok(ms < 6, "proof check took " + ms.toFixed(2) + " ms");
});

test("each wallet can be hidden from the trading list, and a removed wallet is remembered as blocked", async () => {
  const t = setup(); const cookie = await signIn(t);
  await link(t, cookie, {}, { listed: true });
  await link(t, cookie, { actor: "georgecarlin", expiresIn: 70000 });
  let v = await j(await t.call(req("/wallet/visibility", { method: "POST", cookie, body: { account: "georgecarlin", public: false } })));
  assert.equal(v.status, 200);
  assert.deepEqual(v.body.wallets.map(w => [w.account, w.public]), [["marklarxnfts", true], ["georgecarlin", false]]);
  let list = await j(await t.call(req("/traders")));
  assert.deepEqual(list.body.traders[0].wallets.map(w => w.account), ["marklarxnfts"], "hidden wallet must not be listed");

  // linking the hidden wallet again keeps it hidden
  await link(t, cookie, { actor: "georgecarlin", expiresIn: 80000 });
  list = await j(await t.call(req("/traders")));
  assert.deepEqual(list.body.traders[0].wallets.map(w => w.account), ["marklarxnfts"]);

  // someone else's wallet can't be changed
  const other = await signIn(t, "999999999999999999");
  await j(await t.call(req("/wallet/visibility", { method: "POST", cookie: other, body: { account: "marklarxnfts", public: false } })));
  list = await j(await t.call(req("/traders")));
  assert.deepEqual(list.body.traders[0].wallets.map(w => w.account), ["marklarxnfts"]);

  // removing a wallet records a block; linking it yourself again lifts the block
  await t.call(req("/wallet/unlink", { method: "POST", cookie, body: { account: "georgecarlin" } }));
  assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM wallet_blocks WHERE account = 'georgecarlin'").first()).n, 1);
  await link(t, cookie, { actor: "georgecarlin", expiresIn: 90000 });
  assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM wallet_blocks WHERE account = 'georgecarlin'").first()).n, 0);
});

test("an existing database from the first version gets the new column", async () => {
  const t = setup();
  // the first version's wallets table, without the "public" column
  t.env.DB._sql.exec("CREATE TABLE wallets (account TEXT PRIMARY KEY, discord_id TEXT NOT NULL, source TEXT NOT NULL, verified_at INTEGER, created_at INTEGER NOT NULL)");
  t.env.DB._sql.exec("INSERT INTO wallets VALUES ('marklarxnfts','123456789012345678','verified',1,1)");
  const cookie = await signIn(t);
  const me = await j(await t.call(req("/me", { cookie })));
  assert.deepEqual(me.body.wallets.map(w => [w.account, w.public]), [["marklarxnfts", true]]);
});
