/* Talking to Discord: checking that a request really came from Discord, and calling Discord's API
   within Cloudflare's free-plan limit of 50 outside calls per run. */

export const API = "https://discord.com/api/v10";
export const SITE = "https://bongsleyinstitute.com";

const hex = h => {
  if (typeof h !== "string" || !/^[0-9a-f]*$/i.test(h) || h.length % 2) return null;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
};
let keyMemo = null;
async function publicKey(hexKey) {
  if (keyMemo && keyMemo.hex === hexKey) return keyMemo.key;
  const raw = hex(hexKey);
  if (!raw || raw.length !== 32) throw new Error("DISCORD_PUBLIC_KEY is missing or wrong in wrangler.toml");
  const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  keyMemo = { hex: hexKey, key };
  return key;
}

/* Discord signs every request it sends to the bot. Anything without a valid signature is refused,
   so nobody else can pretend to be Discord. Returns the request body text, or null if it isn't genuine. */
export async function verifyRequest(req, publicKeyHex, now = Date.now()) {
  const sig = hex(req.headers.get("x-signature-ed25519") || ""), ts = req.headers.get("x-signature-timestamp") || "";
  if (!sig || sig.length !== 64 || !/^\d{9,11}$/.test(ts)) return null;
  if (Math.abs(now / 1000 - Number(ts)) > 300) return null;           // older than 5 minutes: refuse replays
  const body = await req.text();
  const ok = await crypto.subtle.verify({ name: "Ed25519" }, await publicKey(publicKeyHex), sig, new TextEncoder().encode(ts + body));
  return ok ? body : null;
}

export class OutOfCalls extends Error {}
export class RateLimited extends Error { constructor(after) { super("rate limited"); this.after = after; } }

/* Counts outside calls for this run. Cloudflare's free plan allows 50; a few are kept for the WAX servers. */
export function budget(n = 44) { return { left: n }; }
export async function call(b, url, init) {
  if (b.left <= 0) throw new OutOfCalls();
  b.left--;
  return fetch(url, init);
}

/* One Discord API call with the bot's token. Returns { ok, status, data, code }. */
export async function discord(env, b, path, { method = "GET", body } = {}) {
  const r = await call(b, API + path, {
    method,
    headers: { authorization: "Bot " + env.DISCORD_BOT_TOKEN, "content-type": "application/json", "user-agent": "DiscordBot (https://bongsleyinstitute.com, 1)" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null; try { data = await r.json(); } catch (e) {}
  if (r.status === 429) throw new RateLimited(Number(data && data.retry_after) || 5);
  return { ok: r.ok, status: r.status, data, code: data && data.code };
}

// Interaction replies (what the bot answers a slash command with)
const NO_PINGS = { parse: [] };
export function reply(content, { ephemeral = false, embeds, components } = {}) {
  return { type: 4, data: { content, embeds, components, flags: ephemeral ? 64 : 0, allowed_mentions: NO_PINGS } };
}
export function update(content, { embeds, components } = {}) { return { type: 7, data: { content, embeds, components, allowed_mentions: NO_PINGS } }; }
export const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
export const button = (label, custom_id, style = 2) => ({ type: 2, style, label, custom_id });
export const linkButton = (label, url) => ({ type: 2, style: 5, label, url });
export const row = (...components) => ({ type: 1, components });

/* A direct message to one person (Discord finds or opens the DM channel). Returns true if it was delivered. */
export async function dm(env, b, userId, body) {
  const ch = await discord(env, b, "/users/@me/channels", { method: "POST", body: { recipient_id: String(userId) } });
  if (!ch.ok || !ch.data || !ch.data.id) return false;
  const r = await discord(env, b, `/channels/${ch.data.id}/messages`, { method: "POST", body: { allowed_mentions: { parse: [] }, ...body } });
  return r.ok;
}
/* When Discord received something, from its ID ("snowflake"). */
export const snowflakeTime = id => { try { return Number((BigInt(id) >> 22n) + 1420070400000n); } catch (e) { return Date.now(); } };
export const modal = (custom_id, title, inputs) => ({ type: 9, data: { custom_id, title: title.slice(0, 45), components: inputs.map(x => row({ type: 4, required: true, style: 1, ...x, label: x.label.slice(0, 45), placeholder: x.placeholder ? x.placeholder.slice(0, 100) : undefined })) } });
export const modalValue = (i, id) => { for (const r of (i.data && i.data.components) || []) for (const c of r.components || []) if (c.custom_id === id) return String(c.value || ""); return ""; };
