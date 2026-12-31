/* Weekly results (Trivia Week Champ, Dunce Cap), event results, and prizes from the prize wallet.

   Week: Thursday 12:01 AM to the next Thursday 12:01 AM Eastern.
   - Wednesday 12:01 AM (24 hours before a week starts): a random NFT in the prize wallet is picked for that week, and
     the admin gets a DM. A daily DM warns when fewer than 2 NFTs are left.
   - When a week ends: the most points wins (ties: more right answers). The most wrong answers gets the Dunce Cap
     (ties: lowest accuracy; never the winner). Roles and the "Dunce Cap Wearer" nickname are given in servers that allow them.
   - The winner needs a wallet: /wallet, or a wallet verified on the site. Without one within 48 hours, the prize
     goes to second place (who also gets 48 hours). Price guesses never count as wrong. */
import { db } from "../../../shared/schema.mjs";
import { discord, dm, SITE, OutOfCalls, RateLimited } from "../discord.mjs";
import { week, et, fromEt } from "./time.mjs";
import { adminId } from "./engine.mjs";
import { sendNft, prizeAccount } from "./chain.mjs";

export const CHAMP = "Trivia Week Champ", DUNCE = "Bongsley Dunce Cap", DUNCE_NICK = "Dunce Cap Wearer";
const WAIT = 48 * 3600e3;
const AA = ["https://wax.api.atomicassets.io", "https://wax-atomic-api.eosphere.io", "https://wax-atomic.alcor.exchange"];
const getState = async (D, k) => { const r = await D.prepare("SELECT v FROM bot_state WHERE k = ?").bind(k).first(); return r ? r.v : null; };
const setState = (D, k, v) => D.prepare("INSERT INTO bot_state (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(k, String(v));
const fmtDay = ms => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });

/* ---------- scores ---------- */
export async function standings(D, scope, wk) {
  const where = wk ? "r.scope = ? AND r.week = ?" : "r.scope = ?";
  const st = D.prepare(`SELECT a.discord_id AS id, MAX(a.name) AS name, SUM(COALESCE(a.points, 0)) AS pts,
      SUM(CASE WHEN a.right = 1 THEN 1 ELSE 0 END) AS rights,
      SUM(CASE WHEN a.right = 0 AND r.kind != 'price' THEN 1 ELSE 0 END) AS wrongs, COUNT(*) AS n
    FROM quiz_answers a JOIN quiz_rounds r ON r.id = a.round_id WHERE ${where} AND r.revealed = 1
    GROUP BY a.discord_id ORDER BY pts DESC, rights DESC, n ASC, MIN(a.at) ASC`);
  return ((await (wk ? st.bind(scope, wk) : st.bind(scope)).all()).results || []);
}
export function pickDunce(rows, winnerId) {
  const c = rows.filter(r => r.id !== winnerId && r.wrongs > 0);
  const acc = r => r.rights / Math.max(1, r.rights + r.wrongs);
  c.sort((a, b) => b.wrongs - a.wrongs || acc(a) - acc(b) || b.n - a.n);
  return c[0] || null;
}

/* ---------- the prize wallet ---------- */
async function aa(path) {
  for (const h of AA) { try { const r = await fetch(h + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) }); if (r.ok) { const j = await r.json(); if (j && j.success) return j.data; } } catch (e) {} }
  throw new Error("WAX NFT servers didn't answer");
}
export async function prizeAssets(env, b) {
  if (b.left < 2) throw new OutOfCalls();
  b.left--;
  const list = await aa(`/atomicassets/v1/assets?owner=${prizeAccount(env)}&limit=100&page=1&order=asc&sort=asset_id`);
  return (list || []).map(a => ({ id: String(a.asset_id), name: String(a.name || (a.data && a.data.name) || "NFT #" + a.asset_id).slice(0, 80), collection: a.collection && a.collection.collection_name }));
}
async function reserved(D) {
  return new Set(((await D.prepare("SELECT prize_asset FROM quiz_awards WHERE status IN ('picked', 'awaiting_wallet', 'sending') AND prize_asset != ''").all()).results || []).map(r => r.prize_asset));
}
/* Reserve a random prize for an award ('week:<Thursday>' or 'event:<id>'). Returns the award row or null if the wallet is empty. */
export async function reservePrize(env, D, b, award, now) {
  const have = await prizeAssets(env, b), taken = await reserved(D);
  const free = have.filter(a => !taken.has(a.id));
  if (!free.length) {
    await D.prepare("INSERT INTO quiz_awards (award, status, updated_at) VALUES (?, 'none', ?) ON CONFLICT (award) DO NOTHING").bind(award, now).run();
    return null;
  }
  const p = free[Math.floor(Math.random() * free.length)];
  await D.prepare("INSERT INTO quiz_awards (award, prize_asset, prize_name, status, updated_at) VALUES (?, ?, ?, 'picked', ?) ON CONFLICT (award) DO NOTHING").bind(award, p.id, p.name, now).run();
  return { ...p, left: free.length - 1 };
}
const assetLink = id => `https://wax.atomichub.io/explorer/asset/wax-mainnet/${id}`;

/* ---------- giving out a prize ---------- */
async function walletFor(D, id) {
  const p = await D.prepare("SELECT prize_wallet FROM quiz_players WHERE discord_id = ?").bind(id).first();
  if (p && p.prize_wallet) return p.prize_wallet;
  const w = await D.prepare("SELECT account FROM wallets WHERE discord_id = ? AND source = 'verified' ORDER BY created_at LIMIT 1").bind(id).first();
  return w ? w.account : "";
}
const awardLabel = award => award.startsWith("week:") ? "the Bongsley quiz week of " + fmtDay(Date.parse(award.slice(5) + "T12:00:00Z")) : "a Bongsley quiz event";
async function tryAward(env, D, b, a, now) {
  if (!a.prize_asset || !a.prize_to_id) return;
  const wallet = await walletFor(D, a.prize_to_id);
  if (!wallet) {
    if (a.status !== "awaiting_wallet") {
      await D.prepare("UPDATE quiz_awards SET status = 'awaiting_wallet', deadline = ?, updated_at = ? WHERE award = ?").bind(now + WAIT, now, a.award).run();
      await dm(env, b, a.prize_to_id, { content: `🏆 You won **${a.prize_name}** in ${awardLabel(a.award)}! To get it, add a WAX wallet within 48 hours: type \`/wallet yourwalletname\` in a server with the Bongsley bot, or link a wallet at ${SITE}/account/` }).catch(() => false);
    }
    return;
  }
  const admin = await adminId(env, D, b);
  if (!env.PRIZE_KEY) {
    // no prize key yet: hand it to the admin to send by hand
    await D.prepare("UPDATE quiz_awards SET status = 'failed', prize_wallet = ?, updated_at = ? WHERE award = ?").bind(wallet, now, a.award).run();
    if (admin) await dm(env, b, admin, { content: `🎁 Please send **${a.prize_name}** (#${a.prize_asset}) from marklarprize to \`${wallet}\` for ${awardLabel(a.award)} (the prize key isn't set up, so the bot can't send it). ${assetLink(a.prize_asset)}` }).catch(() => false);
    await dm(env, b, a.prize_to_id, { content: `🏆 You won **${a.prize_name}** in ${awardLabel(a.award)}! It'll be sent to \`${wallet}\` soon.` }).catch(() => false);
    return;
  }
  await D.prepare("UPDATE quiz_awards SET status = 'sending', prize_wallet = ?, updated_at = ? WHERE award = ?").bind(wallet, now, a.award).run();
  const r = await sendNft(env, b, { asset: a.prize_asset, to: wallet, memo: "Bongsley quiz prize: " + awardLabel(a.award) });
  if (r.ok) {
    await D.prepare("UPDATE quiz_awards SET status = 'sent', tx = ?, updated_at = ? WHERE award = ?").bind(r.tx, now, a.award).run();
    await dm(env, b, a.prize_to_id, { content: `🎁 Your prize **${a.prize_name}** was sent to \`${wallet}\`. https://waxblock.io/transaction/${r.tx}` }).catch(() => false);
    if (admin) await dm(env, b, admin, { content: `🎁 Prize sent: **${a.prize_name}** (#${a.prize_asset}) to \`${wallet}\` for ${awardLabel(a.award)}. https://waxblock.io/transaction/${r.tx}` }).catch(() => false);
  } else {
    const tries = a.tries + 1;
    await D.prepare("UPDATE quiz_awards SET status = ?, tries = ?, updated_at = ? WHERE award = ?").bind(tries >= 3 ? "failed" : "sending", tries, now, a.award).run();
    if (tries >= 3 && admin) await dm(env, b, admin, { content: `⚠️ The prize **${a.prize_name}** (#${a.prize_asset}) couldn't be sent to \`${wallet}\` for ${awardLabel(a.award)}: ${r.error}\nYou can send it yourself from marklarprize on AtomicHub: ${assetLink(a.prize_asset)}` }).catch(() => false);
  }
}
/* Prizes waiting on a wallet, a resend, or a deadline. */
async function prizeChores(env, D, b, now) {
  const rows = (await D.prepare("SELECT * FROM quiz_awards WHERE status IN ('awaiting_wallet', 'sending') ORDER BY updated_at LIMIT 3").all()).results || [];
  for (const a of rows) {
    if (b.left < 8) break;
    if (a.status === "sending" && now - a.updated_at < 10 * 60000) continue;      // a send in progress or just failed: wait a bit
    if (a.status === "awaiting_wallet" && a.deadline && now > a.deadline) {
      // time's up: offer it to second place once, then give up (the prize stays in the wallet)
      let res = {}; try { res = JSON.parse(a.results || "{}"); } catch (e) {}
      const next = res.second && res.second !== a.prize_to_id && a.prize_to_id === a.winner_id ? res.second : null;
      if (next) {
        await D.prepare("UPDATE quiz_awards SET prize_to_id = ?, status = 'picked', deadline = NULL, updated_at = ? WHERE award = ?").bind(next, now, a.award).run();
        await tryAward(env, D, b, { ...a, prize_to_id: next, status: "picked" }, now);
      } else {
        await D.prepare("UPDATE quiz_awards SET status = 'unclaimed', updated_at = ? WHERE award = ?").bind(now, a.award).run();
        const admin = await adminId(env, D, b);
        if (admin) await dm(env, b, admin, { content: `Nobody added a wallet in time for **${a.prize_name}** (${awardLabel(a.award)}), so it stays in the prize wallet.` }).catch(() => false);
      }
      continue;
    }
    await tryAward(env, D, b, a, now);
  }
}

/* ---------- roles and nicknames ---------- */
async function memberOf(env, b, g, u) { const r = await discord(env, b, `/guilds/${g}/members/${u}`); return r.ok ? r.data : null; }
async function roleId(env, b, g, name, roles) {
  const found = roles.find(r => String(r.name).toLowerCase() === name.toLowerCase());
  if (found) return found.id;
  const r = await discord(env, b, `/guilds/${g}/roles`, { method: "POST", body: { name, permissions: "0", mentionable: false } });
  return r.ok && r.data ? r.data.id : null;
}
async function honours(env, D, b, server, winnerId, dunceId, until, now, notes) {
  const g = server.guild_id;
  const winner = winnerId ? await memberOf(env, b, g, winnerId) : null, dunce = dunceId ? await memberOf(env, b, g, dunceId) : null;
  if (server.roles && (winner || dunce)) {
    const all = await discord(env, b, `/guilds/${g}/roles`);
    const roles = all.ok && Array.isArray(all.data) ? all.data : [];
    if (winner) { const id = await roleId(env, b, g, CHAMP, roles); if (id) { const r = await discord(env, b, `/guilds/${g}/members/${winnerId}/roles/${id}`, { method: "PUT" }); if (!r.ok) notes.push(`couldn't give ${CHAMP} in a server (my role may be below it)`); } }
    if (dunce) { const id = await roleId(env, b, g, DUNCE, roles); if (id) { const r = await discord(env, b, `/guilds/${g}/members/${dunceId}/roles/${id}`, { method: "PUT" }); if (!r.ok) notes.push(`couldn't give ${DUNCE} in a server (my role may be below it)`); } }
  }
  if (server.nick && dunce) {
    const r = await discord(env, b, `/guilds/${g}/members/${dunceId}`, { method: "PATCH", body: { nick: DUNCE_NICK } });
    if (r.ok) await D.prepare("INSERT INTO quiz_nicks (guild_id, discord_id, old_nick, until) VALUES (?, ?, ?, ?) ON CONFLICT (guild_id, discord_id) DO UPDATE SET until = excluded.until")
      .bind(g, dunceId, dunce.nick === DUNCE_NICK ? null : dunce.nick || null, until).run();
  }
}
async function restoreNicks(env, D, b, now) {
  const due = (await D.prepare("SELECT * FROM quiz_nicks WHERE until <= ? LIMIT 3").bind(now).all()).results || [];
  for (const n of due) {
    if (b.left < 4) break;
    const m = await memberOf(env, b, n.guild_id, n.discord_id);
    // only put it back if they're still the Dunce Cap Wearer (they may have changed it themselves)
    if (m && m.nick === DUNCE_NICK) await discord(env, b, `/guilds/${n.guild_id}/members/${n.discord_id}`, { method: "PATCH", body: { nick: n.old_nick || null } });
    await D.prepare("DELETE FROM quiz_nicks WHERE guild_id = ? AND discord_id = ?").bind(n.guild_id, n.discord_id).run();
  }
}

/* ---------- results messages ---------- */
function resultsMessage(title, rows, winner, dunce, prize, extra) {
  const top = rows.slice(0, 5).map((r, i) => `${["🥇", "🥈", "🥉", "4.", "5."][i]} ${r.name}: ${r.pts} point${r.pts === 1 ? "" : "s"}`).join("\n");
  const lines = [top || "Nobody played."];
  if (winner) lines.push(`\n🏆 **${CHAMP}: ${winner.name}**`);
  if (dunce) lines.push(`🎓 **${DUNCE}: ${dunce.name}** (${dunce.wrongs} wrong answer${dunce.wrongs === 1 ? "" : "s"})`);
  if (prize) lines.push(`🎁 Prize: **${prize.name}** → ${prize.to}`);
  if (extra) lines.push(extra);
  return { embeds: [{ title, description: lines.join("\n").slice(0, 4000), color: 0xf4c86a, footer: { text: "Scores: /leaderboard · Prize wallet: /wallet" } }], allowed_mentions: { parse: [] } };
}

/* ---------- weekly ---------- */
async function weekly(env, D, b, now) {
  const cur = week(now), last = week(cur.start - 1000), nextWk = week(cur.end + 1000);
  // 1. Wednesday 12:01 AM: pick next week's prize (24 hours ahead) and tell the admin. (The very first week gets one straight away.)
  for (const [wk, label] of [[cur, "This week's"], [nextWk, "Next week's"]]) {
    if (wk === nextWk && now < cur.end - 24 * 3600e3) continue;
    const have = await D.prepare("SELECT award FROM quiz_awards WHERE award = ?").bind("week:" + wk.key).first();
    if (have || b.left <= 8) continue;
    const p = await reservePrize(env, D, b, "week:" + wk.key, now);
    const admin = await adminId(env, D, b);
    if (admin) await dm(env, b, admin, { content: p ? `🎁 ${label} Bongsley quiz prize (week starting ${fmtDay(wk.start)}): **${p.name}** (#${p.id}) ${assetLink(p.id)}\n${p.left} prize${p.left === 1 ? "" : "s"} left after this one.`
      : `⚠️ The prize wallet is empty, so ${label.toLowerCase()} Bongsley quiz has no prize. Send NFTs to marklarprize to add some.` }).catch(() => false);
  }
  // 2. last week's results (once, then server by server)
  const key = "week:" + last.key;
  let a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind(key).first();
  if (a && JSON.parse(a.done_servers || "[]").includes("*")) return;
  if (!a) { await D.prepare("INSERT INTO quiz_awards (award, status, updated_at) VALUES (?, 'none', ?) ON CONFLICT (award) DO NOTHING").bind(key, now).run(); a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind(key).first(); }
  let res;
  if (!a.results) {
    const rows = await standings(D, "bongsley", last.key);
    const winner = rows[0] && rows[0].pts > 0 ? rows[0] : null, dunce = pickDunce(rows, winner && winner.id);
    res = { rows: rows.slice(0, 10), winner, dunce, second: rows[1] && rows[1].pts > 0 ? rows[1].id : null };
    await D.prepare("UPDATE quiz_awards SET results = ?, winner_id = ?, dunce_id = ?, prize_to_id = ?, updated_at = ? WHERE award = ?")
      .bind(JSON.stringify(res), winner ? winner.id : "", dunce ? dunce.id : "", winner && a.prize_asset ? winner.id : "", now, key).run();
    a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind(key).first();
  } else res = JSON.parse(a.results);
  if (!res.rows.length || !res.winner) {
    // nobody played (or nobody scored): nothing to announce, and the week's prize goes back for another week
    await D.prepare(`UPDATE quiz_awards SET done_servers = '["*"]', status = CASE WHEN status = 'picked' THEN 'unclaimed' ELSE status END WHERE award = ?`).bind(key).run();
    if (!res.rows.length) return;
  }
  const done = new Set(JSON.parse(a.done_servers || "[]"));
  const servers = ((await D.prepare("SELECT * FROM quiz_servers WHERE global = 1").all()).results || []).filter(s => !done.has(s.guild_id));
  const thisWeek = await D.prepare("SELECT prize_name FROM quiz_awards WHERE award = ?").bind("week:" + cur.key).first();
  const msg = resultsMessage(`🏆 Bongsley quiz results · week of ${fmtDay(last.start)}`, res.rows, res.winner, res.dunce,
    a.prize_asset && res.winner ? { name: a.prize_name, to: res.winner.name } : null,
    thisWeek && thisWeek.prize_name ? `\nThis week's prize: **${thisWeek.prize_name}**` : "");
  const notes = [];
  for (const sv of servers) {
    if (b.left < 10) break;
    try {
      if (!sv.paused) await discord(env, b, `/channels/${sv.channel_id}/messages`, { method: "POST", body: msg });
      await honours(env, D, b, sv, res.winner && res.winner.id, res.dunce && res.dunce.id, cur.end, now, notes);
      done.add(sv.guild_id);
    } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; }
  }
  const all = servers.every(s => done.has(s.guild_id));
  if (all) done.add("*");
  await D.prepare("UPDATE quiz_awards SET done_servers = ? WHERE award = ?").bind(JSON.stringify([...done]), key).run();
  if (all && a.prize_asset && res.winner && a.status === "picked") await tryAward(env, D, b, { ...a, prize_to_id: res.winner.id }, now);
}

/* ---------- events ---------- */
async function events(env, D, b, now) {
  const ended = (await D.prepare(`SELECT s.* FROM quiz_sessions s WHERE s.kind = 'event' AND s.status IN ('done', 'stopped')
      AND NOT EXISTS (SELECT 1 FROM bot_state WHERE k = 'event_done:' || s.id) LIMIT 2`).all()).results || [];
  for (const s of ended) {
    if (b.left < 8) break;
    const open = await D.prepare("SELECT COUNT(*) AS n FROM quiz_rounds WHERE session_id = ? AND revealed != 1").bind(s.id).first();
    if (open && open.n) continue;
    const rows = await standings(D, s.scope), winner = rows[0] && rows[0].pts > 0 ? rows[0] : null;
    const a = s.prize ? await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("event:" + s.id).first() : null;
    const msg = resultsMessage(`🏁 ${s.title || "Bongsley quiz event"} · final scores`, rows, winner, null, a && a.prize_asset && winner ? { name: a.prize_name, to: winner.name } : null, "");
    let list = []; try { list = JSON.parse(s.servers); } catch (e) {}
    const targets = list === "global" ? ((await D.prepare("SELECT guild_id AS g, channel_id AS c FROM quiz_servers WHERE global = 1 AND paused = 0").all()).results || []) : list;
    for (const t of targets) { try { await discord(env, b, `/channels/${t.c}/messages`, { method: "POST", body: msg }); } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; } }
    await setState(D, "event_done:" + s.id, now).run();
    if (a && a.prize_asset && a.status === "picked") {
      if (winner) {
        await D.prepare("UPDATE quiz_awards SET results = ?, winner_id = ?, prize_to_id = ?, updated_at = ? WHERE award = ?")
          .bind(JSON.stringify({ second: rows[1] && rows[1].pts > 0 ? rows[1].id : null }), winner.id, winner.id, now, a.award).run();
        await tryAward(env, D, b, { ...a, winner_id: winner.id, prize_to_id: winner.id, results: JSON.stringify({ second: rows[1] && rows[1].pts > 0 ? rows[1].id : null }) }, now);
      } else await D.prepare("UPDATE quiz_awards SET status = 'unclaimed', updated_at = ? WHERE award = ?").bind(now, a.award).run();   // nobody scored: the prize goes back
    }
  }
}

/* ---------- daily ---------- */
async function daily(env, D, b, now) {
  const e = et(now), day = `${e.y}-${e.m}-${e.d}`;
  if (e.h < 12 || (await getState(D, "prize_check_day")) === day || b.left < 6) return;
  await setState(D, "prize_check_day", day).run();
  const have = await prizeAssets(env, b).catch(() => null);
  if (!have) return;
  const taken = await reserved(D), free = have.filter(a => !taken.has(a.id)).length;
  if (free < 2) {
    const admin = await adminId(env, D, b);
    if (admin) await dm(env, b, admin, { content: free ? `⚠️ Only ${free} prize NFT is left in the prize wallet that isn't already promised to someone. Send more to marklarprize.` : "⚠️ The prize wallet has no prize NFTs left that aren't already promised. Send more to marklarprize." }).catch(() => false);
  }
}

export async function runAwards(env, b, now = Date.now()) {
  const D = await db(env);
  try {
    await weekly(env, D, b, now);
    await events(env, D, b, now);
    await prizeChores(env, D, b, now);
    await restoreNicks(env, D, b, now);
    await daily(env, D, b, now);
  } catch (e) { if (!(e instanceof OutOfCalls || e instanceof RateLimited)) throw e; }
}
