/* Checks a wallet's "this is me" login proof (an identity proof from Anchor or Cloud Wallet).
   Nothing is sent to the chain; this only reads the account's public keys and checks the signature.

   A proof is accepted only when ALL of these are true:
   - it was made for the WAX main chain
   - it was made for this site: scope "bongsley" (Anchor) or the one-time code we handed out (Cloud Wallet)
   - it is recent (not expired more than 2 minutes ago, and not set to expire more than a day ahead)
   - the key that made the signature can, on its own, act for that account's permission (read live from WAX) */
import { IdentityProof } from "@wharfkit/signing-request";
import { Authority, PublicKey } from "@wharfkit/antelope";
import * as secp from "@noble/secp256k1";

/* The signature check itself, done with noble-secp256k1 (much faster than the general library),
   with the general library as a backup. Antelope signatures are 65 bytes: [recovery flag, r(32), s(32)]. */
export const stats = { noble: 0, backup: 0 };
export function recoverKey(proof) {
  try {
    const sig = proof.signature, data = sig.data.array;
    if (String(sig.type) !== "K1" || data.length !== 65) throw new Error("not K1");
    const flag = data[0], rec = flag >= 31 ? flag - 31 : flag - 27;
    if (rec < 0 || rec > 3) throw new Error("bad recovery flag");
    const digest = proof.transaction.signingDigest(proof.chainId).array;
    const point = secp.Signature.fromCompact(data.slice(1)).addRecoveryBit(rec).recoverPublicKey(digest);
    const key = PublicKey.from({ type: "K1", compressed: point.toRawBytes(true) });
    stats.noble++;
    return key;
  } catch (e) {
    stats.backup++;
    return proof.recover();
  }
}

export const WAX_CHAIN_ID = "1064487b3cd1a897ce03ae5b6a865651747e2e152090f99c1d19d44e01aea5a4";
export const APP_SCOPE = "bongsley";
const RPC = ["https://wax.eosusa.io", "https://api.waxsweden.org", "https://wax.greymass.com", "https://wax.eosrio.io"];

export class ProofError extends Error {
  constructor(message, detail) { super(message); this.detail = detail || ""; }
}

async function getAccount(account, fetcher) {
  let last = "";
  for (const host of RPC) {
    try {
      const r = await fetcher(host + "/v1/chain/get_account", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account_name: account })
      });
      if (r.status === 500) {               // the chain answers 500 for an account that doesn't exist
        const t = await r.text();
        if (/unknown key|does not exist|account_query_exception/i.test(t)) throw new ProofError("That WAX account doesn't exist.");
        last = host + " 500"; continue;
      }
      if (!r.ok) { last = host + " " + r.status; continue; }
      return await r.json();
    } catch (e) {
      if (e instanceof ProofError) throw e;
      last = host + " " + (e && e.message);
    }
  }
  throw new ProofError("Couldn't reach WAX to check the wallet. Please try again in a minute.", last);
}

/* proofText: the proof as text ("EOSIO …"). nonce: the one-time code for this attempt.
   Returns { account, permission, scope, expiresAt }. Throws ProofError with a plain message. */
export async function verifyProof(proofText, nonce, opts = {}) {
  const now = opts.now || Date.now(), fetcher = opts.fetch || fetch;
  let proof;
  try { proof = IdentityProof.from(String(proofText)); }
  catch (e) { throw new ProofError("The wallet's sign-in proof couldn't be read.", String(e && e.message)); }

  if (String(proof.chainId) !== WAX_CHAIN_ID) throw new ProofError("That proof is for a different blockchain.");
  const scope = String(proof.scope);
  if (scope !== APP_SCOPE && scope !== String(nonce)) throw new ProofError("That proof wasn't made for this site.", "scope " + scope);
  const exp = proof.expiration.toMilliseconds();
  if (exp < now - 2 * 60 * 1000) throw new ProofError("That proof has expired. Please try again.", "expired " + new Date(exp).toISOString());
  if (exp > now + 24 * 3600 * 1000) throw new ProofError("That proof's time is invalid.", "expires " + new Date(exp).toISOString());

  const account = String(proof.signer.actor), permission = String(proof.signer.permission);
  if (!/^[a-z1-5.]{1,12}$/.test(account)) throw new ProofError("That proof's account name is invalid.");

  let key;
  try { key = recoverKey(proof); }
  catch (e) { throw new ProofError("The proof's signature couldn't be checked.", String(e && e.message)); }

  const acct = await getAccount(account, fetcher);
  const perm = (acct.permissions || []).find(p => p.perm_name === permission);
  if (!perm) throw new ProofError("That wallet doesn't have the permission it signed with.", permission);
  const auth = Authority.from(perm.required_auth);
  if (!auth.hasPermission(key)) throw new ProofError("The signature doesn't match that wallet's keys.", "key " + String(key));

  return { account, permission, scope, expiresAt: exp, key: String(key) };
}
