// Sends Bongsley quiz prizes that the Discord bot marked "ready" (run by .github/workflows/send-prizes.yml).
// Signing a WAX transaction takes too long for the bot's free Cloudflare plan, so it happens here instead.
// Needs repository secrets: PRIZE_KEY (the prize wallet's limited "prize" key), CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID.
// It only sends what the bot recorded for each prize (NFTs: "id,id,..."; THC: "THC:1500"), from the prize wallet,
// to the wallet the bot recorded for the winner.
import { sendNft, prizeAccount, thcQuantity } from "../workers/bot/src/quiz/chain.mjs";

const DB_ID = "be922de8-5fd7-40fa-977b-8bc07cc59f81";     // the "bongsley" database (not a secret)
const { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, PRIZE_KEY } = process.env;
const env = { PRIZE_KEY, PRIZE_ACCOUNT: process.env.PRIZE_ACCOUNT || "marklarprize", PRIZE_PERMISSION: process.env.PRIZE_PERMISSION || "prize" };
if (!TOKEN || !ACCOUNT) { console.log("No Cloudflare token yet: nothing to do."); process.exit(0); }

async function sql(query, params = []) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DB_ID}/query`, {
    method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" }, body: JSON.stringify({ sql: query, params }) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.success) throw new Error("database: " + JSON.stringify(j && j.errors || r.status));
  return j.result[0];
}
async function owner(asset) {
  for (const h of ["https://wax.api.atomicassets.io", "https://wax-atomic-api.eosphere.io"]) {
    try { const r = await fetch(`${h}/atomicassets/v1/assets/${asset}`); if (r.ok) { const j = await r.json(); if (j && j.data) return j.data.owner; } } catch (e) {}
  }
  return null;
}

// Check the prize key matches marklarprize's "prize" permission (only the public key is shown; the private key never is)
if (PRIZE_KEY) {
  try {
    const A = await import("@wharfkit/antelope");
    const pub = String(A.PrivateKey.from(PRIZE_KEY).toPublic());
    const r = await fetch("https://wax.greymass.com/v1/chain/get_account", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account_name: env.PRIZE_ACCOUNT }) });
    const acct = await r.json();
    const perm = (acct.permissions || []).find(x => x.perm_name === env.PRIZE_PERMISSION);
    const keys = perm ? perm.required_auth.keys.map(k => String(A.PublicKey.from(k.key))) : [];
    const links = perm && perm.linked_actions ? perm.linked_actions.map(l => l.account + "::" + (l.action || "*")).join(", ") : "(not shown by this server)";
    console.log(`Prize key: public key ${pub.slice(0, 10)}…${pub.slice(-6)}. ${env.PRIZE_ACCOUNT}@${env.PRIZE_PERMISSION}: ${perm ? (keys.includes(pub) ? "matches ✓" : "does NOT match ✗") : "permission not found ✗"}, parent ${perm ? perm.parent : "?"}, linked to: ${links}`);
  } catch (e) { console.log("Couldn't check the prize key:", e.message); }
}
const ready = (await sql("SELECT award, prize_asset, prize_wallet, prize_name, tries FROM quiz_awards WHERE status = 'ready'")).results || [];
if (!ready.length) { console.log("No prizes waiting."); process.exit(0); }
if (!PRIZE_KEY) { console.log(`${ready.length} prize(s) waiting, but the PRIZE_KEY secret isn't set up yet. The bot will ask the admin to send them by hand.`); process.exit(0); }
for (const p of ready) {
  // claim it, so two runs can't both send it
  const claim = await sql("UPDATE quiz_awards SET status = 'sending', updated_at = ? WHERE award = ? AND status = 'ready'", [Date.now(), p.award]);
  if (!claim.meta || !claim.meta.changes) continue;
  let what;
  try {
  if (/^THC:\d+(\.\d+)?$/.test(p.prize_asset)) what = { quantity: await thcQuantity({ left: 4 }, p.prize_asset.slice(4)) };
  else {
    const ids = p.prize_asset.split(",").filter(x => /^\d+$/.test(x)), moved = [];
    for (const id of ids) { const who = await owner(id); if (who && who !== prizeAccount(env)) moved.push(`${id} (now owned by ${who})`); }
    if (!ids.length || moved.length) {
      await sql("UPDATE quiz_awards SET status = 'send_failed', tx = ?, updated_at = ? WHERE award = ?", [ids.length ? `not in ${prizeAccount(env)} any more: ${moved.join(", ")}` : "no NFTs recorded", Date.now(), p.award]);
      console.log(p.award, "skipped:", moved.join(", ") || "no NFTs"); continue;
    }
    what = { assets: ids };
  }
  } catch (e) {
    await sql("UPDATE quiz_awards SET status = 'ready', updated_at = ? WHERE award = ?", [Date.now(), p.award]);
    console.log(p.award, "couldn't check the chain, will try again:", e.message); continue;
  }
  const r = await sendNft(env, { left: 20 }, { ...what, to: p.prize_wallet, memo: "Bongsley quiz prize" });
  if (r.ok) {
    await sql("UPDATE quiz_awards SET status = 'sent_new', tx = ?, updated_at = ? WHERE award = ?", [r.tx, Date.now(), p.award]);
    console.log(p.award, "sent", p.prize_name, "to", p.prize_wallet, r.tx);
  } else {
    const tries = (p.tries || 0) + 1;
    await sql("UPDATE quiz_awards SET status = ?, tries = ?, tx = ?, updated_at = ? WHERE award = ?", [tries >= 3 ? "send_failed" : "ready", tries, r.error, Date.now(), p.award]);
    console.log(p.award, "failed (try " + tries + "):", r.error);
  }
}
