/* Checks run before any prize goes out. If anything looks off, the prize is held and the admin gets a DM with what was found
   and two buttons: send it anyway, or pass it to the next person. Nothing is decided automatically. */
import { snowflakeTime } from "../discord.mjs";
import { getSettings } from "./settings.mjs";
import { extraFlags } from "./flags-extra.mjs";

const DAY = 86400e3;

export async function walletsOf(D, id) {
  const out = new Set();
  const p = await D.prepare("SELECT prize_wallet FROM quiz_players WHERE discord_id = ?").bind(id).first();
  if (p && p.prize_wallet) out.add(p.prize_wallet);
  for (const w of (await D.prepare("SELECT account FROM wallets WHERE discord_id = ?").bind(id).all()).results || []) out.add(w.account);
  return out;
}
/* Returns a list of plain-English findings (empty = nothing found). others: [{ id, name }] who played that week. */
export async function flagsFor(env, D, b, { id, wallet, weekKey, others, now }) {
  const s = await getSettings(D), out = [], me = String(id);
  const nameOf = new Map(others.map(o => [String(o.id), o.name || o.id])), who = x => nameOf.get(String(x)) || `someone else (${x})`;
  const rest = others.map(o => String(o.id)).filter(x => x !== me);

  // 1. new Discord account
  const made = snowflakeTime(me), age = Math.floor((now - made) / DAY);
  if (s.minAccountDays && age < s.minAccountDays) out.push(`Their Discord account is only ${age} day${age === 1 ? "" : "s"} old.`);

  // 2. a wallet shared with another Discord account
  const mine = await walletsOf(D, me);
  if (mine.size) {
    const list = JSON.stringify([...mine]);
    const shared = ((await D.prepare(`SELECT account AS w, discord_id AS o FROM wallets WHERE account IN (SELECT value FROM json_each(?1)) AND discord_id != ?2
        UNION SELECT prize_wallet AS w, discord_id AS o FROM quiz_players WHERE prize_wallet IN (SELECT value FROM json_each(?1)) AND discord_id != ?2`).bind(list, me).all()).results || []);
    for (const x of shared) out.push(`Wallet ${x.w} is also linked to ${who(x.o)}.`);
  }

  // the rest of the checks (kept private; see flags-extra.mjs)
  out.push(...(await extraFlags(env, D, b, { me, made, rest, who, weekKey, wallet, now, walletsOf })));
  return [...new Set(out)].slice(0, 15);
}
