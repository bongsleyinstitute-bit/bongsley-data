/* Sending a prize NFT from the prize wallet: the only place anything is signed on WAX for the quiz.
   Used by GitHub's "Send quiz prizes" job (scripts/send-prizes.mjs), not by the bot itself: signing takes longer than
   Cloudflare's free plan allows per run.

   Safety: it can only send prize NFTs or THC, from the prize wallet (PRIZE_ACCOUNT, default marklarprize), using a
   limited key (PRIZE_PERMISSION, default "prize") that WAX itself only allows to transfer NFTs and THC. The key is a
   GitHub secret (PRIZE_KEY), added by the owner in GitHub and never written in code or chat. */
const RPC = ["https://wax.greymass.com", "https://api.wax.alohaeos.com", "https://wax.eosphere.io", "https://wax.eu.eosamsterdam.net"];
export const prizeAccount = env => env.PRIZE_ACCOUNT || "marklarprize";
const validName = a => typeof a === "string" && /^[a-z1-5.]{1,12}$/.test(a) && !a.endsWith(".");

const TOKEN_TRANSFER_ABI = {
  version: "eosio::abi/1.1",
  structs: [{ name: "transfer", base: "", fields: [{ name: "from", type: "name" }, { name: "to", type: "name" }, { name: "quantity", type: "asset" }, { name: "memo", type: "string" }] }],
  actions: [{ name: "transfer", type: "transfer", ricardian_contract: "" }]
};
export const THC_CONTRACT = "token.faded";
const ATOMIC_TRANSFER_ABI = {
  version: "eosio::abi/1.1",
  structs: [{ name: "transfer", base: "", fields: [{ name: "from", type: "name" }, { name: "to", type: "name" }, { name: "asset_ids", type: "uint64[]" }, { name: "memo", type: "string" }] }],
  actions: [{ name: "transfer", type: "transfer", ricardian_contract: "" }]
};

async function rpc(b, path, body, fetcher) {
  let last = null;
  for (const host of RPC) {
    if (b.left <= 0) break;
    b.left--;
    try {
      const r = await fetcher(host + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
      const j = await r.json().catch(() => null);
      if (r.ok && j) return j;
      last = j && j.error ? (j.error.details && j.error.details[0] && j.error.details[0].message) || j.error.what || j.message : "HTTP " + r.status;
      if (r.status >= 400 && r.status < 500 && path.includes("push")) break;   // the chain refused it: trying another server won't help
    } catch (e) { last = e.message; }
  }
  throw new Error(last || "no WAX server answered");
}

/* Builds and signs the transfer (no network). Returned as what push_transaction needs.
   NFTs: { assets: ["1099...", ...], to, memo }. THC: { quantity: "1500.0000 THC", to, memo }. */
export async function buildTransfer(env, info, { asset, assets, quantity, to, memo }) {
  const A = await import("@wharfkit/antelope");
  const from = prizeAccount(env), permission = env.PRIZE_PERMISSION || "prize";
  const ids = (assets || (asset ? [asset] : [])).map(String);
  if (!validName(to)) throw new Error("bad prize transfer");
  if (quantity ? !/^\d+(\.\d+)? THC$/.test(quantity) : !ids.length || ids.length > 20 || !ids.every(x => /^\d{1,20}$/.test(x))) throw new Error("bad prize transfer");
  const key = A.PrivateKey.from(env.PRIZE_KEY);
  // transaction header from the chain's last irreversible block (expires 2 minutes after the chain's current time)
  const id = String(info.last_irreversible_block_id), hexAt = (o, n) => id.substr(o * 2, n * 2);
  const le32 = h => (parseInt(h.substr(6, 2) + h.substr(4, 2) + h.substr(2, 2) + h.substr(0, 2), 16)) >>> 0;
  const header = {
    expiration: new Date(Date.parse(String(info.head_block_time).replace(/Z?$/, "Z")) + 120000).toISOString().slice(0, 19),
    ref_block_num: parseInt(hexAt(0, 4), 16) & 0xffff,
    ref_block_prefix: le32(hexAt(8, 4)),
    max_net_usage_words: 0, max_cpu_usage_ms: 0, delay_sec: 0
  };
  const action = quantity
    ? A.Action.from({ account: THC_CONTRACT, name: "transfer", authorization: [{ actor: from, permission }],
        data: { from, to, quantity, memo: String(memo || "").slice(0, 200) } }, A.ABI.from(TOKEN_TRANSFER_ABI))
    : A.Action.from({ account: "atomicassets", name: "transfer", authorization: [{ actor: from, permission }],
        data: { from, to, asset_ids: ids, memo: String(memo || "").slice(0, 200) } }, A.ABI.from(ATOMIC_TRANSFER_ABI));
  const plain = { ...header, context_free_actions: [], actions: [action], transaction_extensions: [] };
  const tx = A.Transaction.from(plain), digest = tx.signingDigest(info.chain_id);   // (digest of the bare transaction, without signatures)
  const signature = key.signDigest(digest);
  // check before sending: the signature must belong to the prize key
  if (String(signature.recoverDigest(digest)) !== String(key.toPublic())) throw new Error("signature check failed");
  const signed = A.SignedTransaction.from({ ...plain, signatures: [signature], context_free_data: [] });
  return { packed: JSON.parse(JSON.stringify(A.PackedTransaction.fromSigned(signed))), id: String(tx.id), publicKey: String(key.toPublic()) };
}

/* The public key of a private key, and a public key in the PUB_K1_ format (for checking the prize key is the right one). */
export async function keyInfo(privateKey, publicKeys) {
  const A = await import("@wharfkit/antelope");
  return { pub: String(A.PrivateKey.from(privateKey).toPublic()), keys: publicKeys.map(k => String(A.PublicKey.from(k))) };
}
/* THC has 4 decimals; read it from the chain to be sure. */
export async function thcQuantity(b, amount, fetcher = fetch) {
  const j = await rpc(b, "/v1/chain/get_currency_stats", { code: THC_CONTRACT, symbol: "THC" }, fetcher);
  const sup = j && j.THC && String(j.THC.supply || ""), dec = sup && sup.includes(".") ? sup.split(" ")[0].split(".")[1].length : 4;
  return Number(amount).toFixed(dec) + " THC";
}
export async function sendNft(env, b, prize, fetcher = fetch) {
  if (!env.PRIZE_KEY) return { ok: false, error: "The prize key isn't set up yet (PRIZE_KEY in GitHub)." };
  try {
    const info = await rpc(b, "/v1/chain/get_info", {}, fetcher);
    const t = await buildTransfer(env, info, prize);
    const res = await rpc(b, "/v1/chain/push_transaction", t.packed, fetcher);
    return { ok: true, tx: res.transaction_id || t.id };
  } catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 300) }; }
}
