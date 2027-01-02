/* Weekly results, prizes and drawings.

   Week: Thursday 12:01 AM to the next Thursday 12:01 AM Eastern (worked out 15 minutes later, so games in progress can finish).
   - Prizes: the admin picks NFTs for each week on the site's Quiz Prizes page. If none are picked by Wednesday 12:01 AM
     (24 hours before the week), 2 random NFTs from the prize wallet are picked and the admin gets a DM. All go to first place.
   - Most points wins (ties: the fastest total answer time; still tied: one at random, and the admin is told).
     The winner gets the Trivia Week Champ role. The most wrong answers (answers given that were wrong; ties: the lower
     accuracy; never the winner) gets the Bongsley Dunce Cap role and the "Dunce Cap Wearer" nickname for a week, in servers
     that allow them.
   - Games, days and the drawings only count games with answers to at least 4 of the 6 questions (points always count).
   - THC drawings: 1,500 THC among players with a 7-day streak and 10+ games; then 1,000 THC among players with 7+ games
     (not the 1,500 winner). One entry per Discord account and one per wallet.
   - Before anything is sent, the checks in flags.mjs run. If anything is found, the admin decides (DM with buttons).
   - A winner needs a wallet (/wallet, or verified on the site) within 48 hours, or it goes to the next person
     (the week's NFTs: second place; drawings: the next one drawn).
   - GitHub's "Send quiz prizes" job sends prizes marked ready, with the prize key kept there.
   - Daily at noon Eastern: a DM if the prize wallet has fewer than 6 NFTs or less than 5,000 THC. */
import { db } from "../../../shared/schema.mjs";
import { discord, dm, button, row, SITE, OutOfCalls, RateLimited } from "../discord.mjs";
import { week, et } from "./time.mjs";
import { getSettings, getState, setState, adminId, DRAWS, THC, COUNTS_SQL } from "./settings.mjs";
import { flagsFor, walletsOf } from "./flags.mjs";
import { shuffle } from "./pick.mjs";

export const prizeAccount = env => env.PRIZE_ACCOUNT || "marklarprize";
export const CHAMP = "Trivia Week Champ", DUNCE = "Bongsley Dunce Cap", DUNCE_NICK = "Dunce Cap Wearer";
export const LOW = { nfts: 6, thc: 5000 };
const WAIT = 48 * 3600e3, SETTLE = 15 * 60000;
const AA = ["https://wax.api.atomicassets.io", "https://wax-atomic-api.eosphere.io", "https://wax-atomic.alcor.exchange"];
const RPC = ["https://wax.greymass.com", "https://api.wax.alohaeos.com", "https://wax.eosusa.io"];
const ACTIVE = ["picked", "check", "review", "approved", "skip", "awaiting_wallet", "ready", "sending"];
const fmtDay = ms => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

/* ---------- scores ---------- */
export async function standings(D, wkKey) {
  const rows = (await D.prepare(`SELECT discord_id AS id, MAX(name) AS name, SUM(points) AS pts, SUM(time_ms) AS time, SUM(rights) AS rights, SUM(asked) AS asked,
      SUM(answered) AS answered, SUM(CASE WHEN ${COUNTS_SQL} THEN 1 ELSE 0 END) AS plays, COUNT(DISTINCT CASE WHEN ${COUNTS_SQL} THEN day END) AS days
    FROM quiz_runs WHERE week = ? AND test = 0 GROUP BY discord_id HAVING SUM(asked) > 0 ORDER BY pts DESC, time ASC, MIN(started_at) ASC`).bind(wkKey).all()).results || [];
  return rows.map(r => ({ ...r, wrongs: r.answered - r.rights }));
}
export async function eventStandings(D, scope) {
  return ((await D.prepare(`SELECT a.discord_id AS id, MAX(a.name) AS name, SUM(COALESCE(a.points, 0)) AS pts,
      SUM(CASE WHEN a.right = 1 THEN 1 ELSE 0 END) AS rights, COUNT(*) AS n
    FROM quiz_answers a JOIN quiz_rounds r ON r.id = a.round_id WHERE r.scope = ? AND r.revealed = 1
    GROUP BY a.discord_id ORDER BY pts DESC, rights DESC, MIN(a.at) ASC`).bind(scope).all()).results || []);
}
/* the most wrong answers (ties: the lower accuracy), never the winner */
export function pickDunce(rows, winnerId) {
  const c = rows.filter(r => r.id !== winnerId && r.wrongs > 0);
  const acc = r => r.rights / Math.max(1, r.answered);
  c.sort((a, b) => b.wrongs - a.wrongs || acc(a) - acc(b));
  return c[0] || null;
}
/* the winner: most points, then the fastest total time; a tie after that is broken at random */
export function pickWinner(rows) {
  if (!rows.length || !(rows[0].pts > 0)) return { winner: null, tied: [] };
  const tied = rows.filter(r => r.pts === rows[0].pts && r.time === rows[0].time);
  return { winner: tied[Math.floor(Math.random() * tied.length)], tied: tied.length > 1 ? tied : [] };
}

/* ---------- the prize wallet ---------- */
async function aa(path) {
  for (const h of AA) { try { const r = await fetch(h + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) }); if (r.ok) { const j = await r.json(); if (j && j.success) return j.data; } } catch (e) {} }
  throw new Error("WAX NFT servers didn't answer");
}
export async function prizeAssets(env, b) {
  if (b.left < 2) throw new OutOfCalls();
  b.left--;
  const list = await aa(`/atomicassets/v1/assets?owner=${prizeAccount(env)}&limit=1000&page=1&order=asc&sort=asset_id`);
  return (list || []).map(a => ({ id: String(a.asset_id), tpl: a.template ? Number(a.template.template_id) : null,
    name: String(a.name || (a.data && a.data.name) || "NFT #" + a.asset_id).slice(0, 80), collection: a.collection && a.collection.collection_name }));
}
export async function thcBalance(env, b) {
  for (const h of RPC) {
    if (b.left <= 1) return null;
    b.left--;
    try {
      const r = await fetch(h + "/v1/chain/get_currency_balance", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: THC.contract, account: prizeAccount(env), symbol: THC.symbol }), signal: AbortSignal.timeout(6000) });
      if (r.ok) { const j = await r.json(); return Array.isArray(j) ? (j.length ? parseFloat(j[0]) : 0) : null; }
    } catch (e) {}
  }
  return null;
}
/* NFTs already promised: chosen for this week or a later one, or waiting to go to a winner */
export async function reserved(D, now) {
  const out = new Set(), cur = week(now), lastKey = week(cur.start - 1000).key;
  // this week's and later weeks' prizes, and last week's until its results are worked out
  const lastAward = await D.prepare("SELECT status, results FROM quiz_awards WHERE award = ?").bind("week:" + lastKey).first();
  const lastOpen = !lastAward || !lastAward.results || ACTIVE.includes(lastAward.status);
  for (const w of (await D.prepare("SELECT week, prizes FROM quiz_weeks WHERE week >= ?").bind(lastKey).all()).results || [])
    if (w.week !== lastKey || lastOpen) for (const p of J(w.prizes, [])) out.add(String(p.id));
  const act = (await D.prepare(`SELECT prize_asset FROM quiz_awards WHERE status IN (SELECT value FROM json_each(?)) AND prize_asset != ''`).bind(JSON.stringify(ACTIVE)).all()).results || [];
  for (const a of act) if (!a.prize_asset.startsWith("THC:")) for (const id of a.prize_asset.split(",")) out.add(id);
  return out;
}
async function randomPrizes(env, D, b, n, now) {
  const have = await prizeAssets(env, b), taken = await reserved(D, now);
  const free = shuffle(have.filter(a => !taken.has(a.id)));
  return { picked: free.slice(0, n).map(a => ({ id: a.id, tpl: a.tpl, name: a.name })), left: free.length - Math.min(n, free.length) };
}
/* One random NFT for an event's prize (reserved straight away). */
export async function reservePrize(env, D, b, award, now) {
  const { picked, left } = await randomPrizes(env, D, b, 1, now);
  if (!picked.length) return null;
  const p = picked[0];
  await D.prepare("INSERT INTO quiz_awards (award, prize_asset, prize_name, status, updated_at) VALUES (?, ?, ?, 'picked', ?) ON CONFLICT (award) DO NOTHING").bind(award, p.id, p.name, now).run();
  return { ...p, left };
}
const assetLinks = ids => String(ids).split(",").filter(x => /^\d+$/.test(x)).map(id => `https://wax.atomichub.io/explorer/asset/wax-mainnet/${id}`).join(" ");

/* ---------- giving out a prize ---------- */
export async function walletFor(D, id) {
  const p = await D.prepare("SELECT prize_wallet FROM quiz_players WHERE discord_id = ?").bind(id).first();
  if (p && p.prize_wallet) return p.prize_wallet;
  const w = await D.prepare("SELECT account FROM wallets WHERE discord_id = ? AND source = 'verified' ORDER BY created_at LIMIT 1").bind(id).first();
  return w ? w.account : "";
}
export function awardLabel(award) {
  const [kind, key] = award.split(":"), wk = key ? " (week of " + fmtDay(Date.parse(key + "T12:00:00Z")) + ")" : "";
  if (kind === "week") return "the Bongsley pop quiz" + wk;
  const d = DRAWS.find(x => x.key === kind);
  if (d) return `the Bongsley pop quiz ${d.label.split(" (")[0]}${wk}`;
  return "a Bongsley quiz event";
}
const upd = (D, award, sets, vals) => D.prepare(`UPDATE quiz_awards SET ${sets}, updated_at = ? WHERE award = ?`).bind(...vals, Date.now(), award).run();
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
  await D.prepare("UPDATE quiz_awards SET status = 'ready', prize_wallet = ?, tries = 0, updated_at = ? WHERE award = ?").bind(wallet, now, a.award).run();
  await dm(env, b, a.prize_to_id, { content: `🏆 You won **${a.prize_name}** in ${awardLabel(a.award)}! It's being sent to \`${wallet}\` (usually within about 15 minutes).` }).catch(() => false);
}
/* pass a prize to the next person in line (second place, or the next one drawn), or give up */
async function nextInLine(env, D, b, a, now, why) {
  const res = J(a.results, {}), queue = (res.queue || []).filter(x => x !== a.prize_to_id);
  const next = queue.shift();
  if (next) {
    res.queue = queue;
    await D.prepare("UPDATE quiz_awards SET prize_to_id = ?, status = 'check', deadline = NULL, flags = '', results = ?, updated_at = ? WHERE award = ?").bind(next, JSON.stringify(res), now, a.award).run();
    return;
  }
  await D.prepare("UPDATE quiz_awards SET status = 'unclaimed', updated_at = ? WHERE award = ?").bind(now, a.award).run();
  const admin = await adminId(env, D, b);
  if (admin) await dm(env, b, admin, { content: `**${a.prize_name}** (${awardLabel(a.award)}) has nobody left to go to (${why}), so it stays in the prize wallet.` }).catch(() => false);
}
async function weekPlayers(D, a) {
  const key = a.award.split(":")[1];
  if (a.award.startsWith("event:")) return { key: week(Date.now()).key, others: [] };
  return { key, others: (await standings(D, key)).map(r => ({ id: r.id, name: r.name })) };
}
async function checkAward(env, D, b, a, now) {
  const { key, others } = await weekPlayers(D, a);
  const wallet = await walletFor(D, a.prize_to_id);
  const flags = await flagsFor(env, D, b, { id: a.prize_to_id, wallet, weekKey: key, others, now });
  if (!flags.length) { await D.prepare("UPDATE quiz_awards SET status = 'approved', flags = '', updated_at = ? WHERE award = ?").bind(now, a.award).run(); return tryAward(env, D, b, { ...a, status: "approved" }, now); }
  await D.prepare("UPDATE quiz_awards SET status = 'review', flags = ?, updated_at = ? WHERE award = ?").bind(JSON.stringify(flags), now, a.award).run();
  const admin = await adminId(env, D, b), name = (others.find(o => o.id === a.prize_to_id) || {}).name || a.prize_to_id;
  if (admin) await dm(env, b, admin, { content: `🔎 **Held for your review:** ${a.prize_name} for **${name}** (${awardLabel(a.award)}). The checks found:\n${flags.map(f => "• " + f).join("\n")}`.slice(0, 1900),
    components: [row(button("Send it anyway", "qv:ok:" + a.award, 3), button("Give it to the next person", "qv:skip:" + a.award, 4))] }).catch(() => false);
}
/* Prizes moving along: checks, wallets, deadlines, and news from GitHub's sender. */
async function prizeChores(env, D, b, now) {
  const rows = (await D.prepare("SELECT * FROM quiz_awards WHERE status IN ('check', 'approved', 'skip', 'awaiting_wallet', 'sent_new', 'send_failed', 'ready') ORDER BY updated_at LIMIT 4").all()).results || [];
  for (const a of rows) {
    if (b.left < 10) break;
    if (a.status === "check") { await checkAward(env, D, b, a, now); continue; }
    if (a.status === "approved") { await tryAward(env, D, b, a, now); continue; }
    if (a.status === "skip") { await nextInLine(env, D, b, a, now, "you passed it on"); continue; }
    if (a.status === "sent_new") {
      await dm(env, b, a.prize_to_id, { content: `🎁 Your prize **${a.prize_name}** was sent to \`${a.prize_wallet}\`. https://waxblock.io/transaction/${a.tx}` }).catch(() => false);
      const admin = await adminId(env, D, b);
      if (admin) await dm(env, b, admin, { content: `🎁 Prize sent: **${a.prize_name}** to \`${a.prize_wallet}\` for ${awardLabel(a.award)}. https://waxblock.io/transaction/${a.tx}` }).catch(() => false);
      await D.prepare("UPDATE quiz_awards SET status = 'sent', updated_at = ? WHERE award = ?").bind(now, a.award).run();
      continue;
    }
    if (a.status === "send_failed" || (a.status === "ready" && now - a.updated_at > 3 * 3600e3)) {
      const admin = await adminId(env, D, b);
      if (admin) await dm(env, b, admin, { content: `⚠️ Please send **${a.prize_name}** from marklarprize to \`${a.prize_wallet}\` for ${awardLabel(a.award)}: the automatic send ${a.status === "send_failed" ? "failed (" + (a.tx || "unknown error").slice(0, 200) + ")" : "hasn't happened (is the prize key set up in GitHub?)"}. ${assetLinks(a.prize_asset)}` }).catch(() => false);
      await D.prepare("UPDATE quiz_awards SET status = 'failed', updated_at = ? WHERE award = ?").bind(now, a.award).run();
      continue;
    }
    if (a.status === "awaiting_wallet" && a.deadline && now > a.deadline) { await nextInLine(env, D, b, a, now, "nobody added a wallet in time"); continue; }
    if (a.status === "awaiting_wallet") await tryAward(env, D, b, a, now);
  }
}
/* the admin's buttons on a held prize */
export async function reviewAward(D, award, ok) {
  const c = await D.prepare("UPDATE quiz_awards SET status = ?, updated_at = ? WHERE award = ? AND status = 'review'").bind(ok ? "approved" : "skip", Date.now(), award).run();
  return !!(c.meta && c.meta.changes);
}

/* ---------- roles and nicknames ---------- */
async function memberOf(env, b, g, u) { const r = await discord(env, b, `/guilds/${g}/members/${u}`); return r.ok ? r.data : null; }
async function roleId(env, b, g, name, roles) {
  const found = roles.find(r => String(r.name).toLowerCase() === name.toLowerCase());
  if (found) return found.id;
  const r = await discord(env, b, `/guilds/${g}/roles`, { method: "POST", body: { name, permissions: "0", mentionable: false } });
  return r.ok && r.data ? r.data.id : null;
}
async function honours(env, D, b, server, winnerId, dunceId, until, notes) {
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
    if (m && m.nick === DUNCE_NICK) await discord(env, b, `/guilds/${n.guild_id}/members/${n.discord_id}`, { method: "PATCH", body: { nick: n.old_nick || null } });
    await D.prepare("DELETE FROM quiz_nicks WHERE guild_id = ? AND discord_id = ?").bind(n.guild_id, n.discord_id).run();
  }
}

/* ---------- results messages ---------- */
function resultsMessage(title, rows, res, extra, champ = CHAMP) {
  const top = rows.slice(0, 5).map((r, i) => `${["🥇", "🥈", "🥉", "4.", "5."][i]} ${r.name}: ${plural(r.pts, "point")}${r.plays != null ? ` (${plural(r.plays, "game")})` : ""}`).join("\n");
  const lines = [top || "Nobody played."];
  if (res.winner) lines.push(`\n🏆 **${champ}: ${res.winner.name}**`);
  if (res.dunce) lines.push(`🎓 **${DUNCE}: ${res.dunce.name}** (${plural(res.dunce.wrongs, "wrong answer")})`);
  if (res.prize && res.winner) lines.push(`🎁 Prize${res.prize.includes(",") ? "s" : ""}: **${res.prize}** → ${res.winner.name}`);
  for (const d of res.draws || []) lines.push(`🎟️ ${d.label}: **${d.name}**`);
  if (extra) lines.push(extra);
  return { embeds: [{ title, description: lines.join("\n").slice(0, 4000), color: 0xf4c86a, footer: { text: "Play: /popquiz · Scores: /leaderboard · Prize wallet: /wallet" } }], allowed_mentions: { parse: [] } };
}

/* ---------- drawings ---------- */
/* entrants with enough games; one entry per wallet (people sharing a wallet count once, picked at random) */
async function entrants(D, rows, d) {
  const ok = shuffle(rows.filter(r => r.plays >= d.plays && r.days >= d.days)), seen = new Set(), out = [];
  for (const r of ok) {
    const ws = [...(await walletsOf(D, r.id))];
    if (ws.some(w => seen.has(w))) continue;
    ws.forEach(w => seen.add(w));
    out.push(r);
  }
  return out;
}
async function drawings(D, key, rows, now) {
  const out = [], winners = new Set();
  for (const d of DRAWS) {
    const list = (await entrants(D, rows, d)).filter(r => !winners.has(r.id));
    if (!list.length) continue;
    const [first, ...rest] = list;          // already shuffled
    winners.add(first.id);
    await D.prepare(`INSERT INTO quiz_awards (award, prize_asset, prize_name, winner_id, prize_to_id, status, results, updated_at) VALUES (?, ?, ?, ?, ?, 'check', ?, ?)
        ON CONFLICT (award) DO NOTHING`)
      .bind(`${d.key}:${key}`, `${THC.symbol}:${d.amount}`, `${d.amount.toLocaleString("en-US")} ${THC.symbol}`, first.id, first.id, JSON.stringify({ queue: rest.slice(0, 10).map(r => r.id), entrants: list.length }), now).run();
    out.push({ key: d.key, label: d.label.split(" (")[0].replace(/^./, c => c.toUpperCase()), id: first.id, name: first.name, entrants: list.length });
  }
  return out;
}

/* ---------- weekly ---------- */
async function weekPrizes(env, D, b, now) {
  const cur = week(now), nextWk = week(cur.end + 1000);
  for (const [wk, label] of [[cur, "This week's"], [nextWk, "Next week's"]]) {
    if (wk === nextWk && now < cur.end - 24 * 3600e3) continue;
    const have = await D.prepare("SELECT prizes, source FROM quiz_weeks WHERE week = ?").bind(wk.key).first();
    if (have && (J(have.prizes, []).length || have.source)) continue;
    if (b.left <= 10) return;
    // prizes from the first version of the quiz (one random NFT) carry over
    const old = await D.prepare("SELECT prize_asset, prize_name FROM quiz_awards WHERE award = ? AND status = 'picked' AND prize_asset != ''").bind("week:" + wk.key).first();
    let picked = [], left = 0;
    if (old) { picked = [{ id: old.prize_asset, tpl: null, name: old.prize_name }]; await D.prepare("DELETE FROM quiz_awards WHERE award = ?").bind("week:" + wk.key).run(); }
    else ({ picked, left } = await randomPrizes(env, D, b, 2, now));
    await D.prepare(`INSERT INTO quiz_weeks (week, prizes, source, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (week) DO UPDATE SET prizes = excluded.prizes, source = excluded.source, updated_at = excluded.updated_at`)
      .bind(wk.key, JSON.stringify(picked), picked.length ? "random" : "none", now).run();
    const admin = await adminId(env, D, b);
    if (admin) await dm(env, b, admin, { content: picked.length
      ? `🎁 ${label} Bongsley quiz prizes (week starting ${fmtDay(wk.start)}) were picked at random: ${picked.map(p => `**${p.name}**${p.tpl ? ` (template #${p.tpl})` : ""}`).join(", ")}.\n${left} unpromised NFT${left === 1 ? "" : "s"} left. You can change them on the Quiz Prizes page: ${SITE}/quiz-prizes/`
      : `⚠️ The prize wallet has no unpromised NFTs, so ${label.toLowerCase()} Bongsley quiz has no NFT prize. Send NFTs to marklarprize, then pick them at ${SITE}/quiz-prizes/` }).catch(() => false);
  }
}
async function weekly(env, D, b, now) {
  await weekPrizes(env, D, b, now);
  const cur = week(now), last = week(cur.start - 1000), key = "week:" + last.key;
  if (now < cur.start + SETTLE) return;
  let a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind(key).first();
  if (a && J(a.done_servers, []).includes("*")) return;
  if (!a) { await D.prepare("INSERT INTO quiz_awards (award, status, updated_at) VALUES (?, 'none', ?) ON CONFLICT (award) DO NOTHING").bind(key, now).run(); a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind(key).first(); }
  let res = J(a.results, null);
  if (!res) {
    // work out the week once (claimed, so it only happens once)
    const c = await D.prepare("UPDATE quiz_awards SET results = '{\"working\":1}', updated_at = ? WHERE award = ? AND results = ''").bind(now, key).run();
    if (!(c.meta && c.meta.changes)) return;
    const rows = await standings(D, last.key), { winner, tied } = pickWinner(rows), dunce = pickDunce(rows, winner && winner.id);
    const wk = await D.prepare("SELECT prizes FROM quiz_weeks WHERE week = ?").bind(last.key).first(), prizes = J(wk && wk.prizes, []);
    const prizeIds = prizes.map(p => p.id).join(","), prizeNames = prizes.map(p => p.name).join(", ");
    const queue = winner ? rows.filter(r => r.id !== winner.id && r.pts > 0).slice(0, 1).map(r => r.id) : [];
    const draws = await drawings(D, last.key, rows, now);
    res = { rows: rows.slice(0, 10).map(r => ({ id: r.id, name: r.name, pts: r.pts, plays: r.plays, time: r.time })), winner: winner && { id: winner.id, name: winner.name },
      dunce: dunce && { id: dunce.id, name: dunce.name, wrongs: dunce.wrongs }, queue, prize: prizeNames, draws, tied: tied.map(t => t.name) };
    const give = winner && prizeIds;
    await D.prepare("UPDATE quiz_awards SET results = ?, winner_id = ?, dunce_id = ?, prize_to_id = ?, prize_asset = ?, prize_name = ?, status = ?, updated_at = ? WHERE award = ?")
      .bind(JSON.stringify(res), winner ? winner.id : "", dunce ? dunce.id : "", give ? winner.id : "", prizeIds, prizeNames, give ? "check" : "none", now, key).run();
    const admin = await adminId(env, D, b);
    if (admin && tied.length) await dm(env, b, admin, { content: `🤝 Exact tie for first in the Bongsley pop quiz (week of ${fmtDay(last.start)}): ${tied.map(t => `**${t.name}**`).join(", ")} had the same points and the same total time. **${winner.name}** was picked at random for the Champ role and the prizes.` }).catch(() => false);
    a = await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind(key).first();
  }
  if (res.working) {
    // a run that stopped halfway through working it out: try again after 10 minutes
    if (now - a.updated_at > 600000) await D.prepare("UPDATE quiz_awards SET results = '' WHERE award = ? AND results = '{\"working\":1}'").bind(key).run();
    return;
  }
  if (!res.rows.length) { await D.prepare(`UPDATE quiz_awards SET done_servers = '["*"]' WHERE award = ?`).bind(key).run(); return; }
  // announce and give roles, server by server
  const done = new Set(J(a.done_servers, []));
  const servers = ((await D.prepare("SELECT * FROM quiz_servers WHERE global = 1").all()).results || []).filter(s => !done.has(s.guild_id));
  const nowWk = await D.prepare("SELECT prizes, style FROM quiz_weeks WHERE week = ?").bind(cur.key).first(), np = J(nowWk && nowWk.prizes, []);
  const extra = [np.length ? `\nThis week's prize${np.length === 1 ? "" : "s"}: ${np.map(p => `**${p.name}**`).join(", ")}` : "", nowWk && nowWk.style === "open" ? "📖 This week is open-book." : nowWk && nowWk.style === "lightning" ? "⚡ This week is a lightning week." : ""].filter(Boolean).join("\n");
  const msg = resultsMessage(`🏆 Bongsley pop quiz results · week of ${fmtDay(last.start)}`, res.rows, res, extra);
  const notes = [];
  for (const sv of servers) {
    if (b.left < 10) break;
    try {
      if (!sv.paused) await discord(env, b, `/channels/${sv.channel_id}/messages`, { method: "POST", body: msg });
      await honours(env, D, b, sv, res.winner && res.winner.id, res.dunce && res.dunce.id, cur.end, notes);
      done.add(sv.guild_id);
    } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; }
  }
  if (servers.every(s => done.has(s.guild_id))) done.add("*");
  await D.prepare("UPDATE quiz_awards SET done_servers = ? WHERE award = ?").bind(JSON.stringify([...done]), key).run();
}

/* ---------- events ---------- */
async function events(env, D, b, now) {
  const ended = (await D.prepare(`SELECT s.* FROM quiz_sessions s WHERE s.kind = 'event' AND s.status IN ('done', 'stopped')
      AND NOT EXISTS (SELECT 1 FROM bot_state WHERE k = 'event_done:' || s.id) LIMIT 2`).all()).results || [];
  for (const s of ended) {
    if (b.left < 8) break;
    const open = await D.prepare("SELECT COUNT(*) AS n FROM quiz_rounds WHERE session_id = ? AND revealed != 1").bind(s.id).first();
    if (open && open.n) continue;
    const rows = await eventStandings(D, s.scope), winner = rows[0] && rows[0].pts > 0 ? rows[0] : null;
    const a = s.prize ? await D.prepare("SELECT * FROM quiz_awards WHERE award = ?").bind("event:" + s.id).first() : null;
    const msg = resultsMessage(`🏁 ${s.title || "Bongsley quiz event"} · final scores`, rows, { winner, prize: a && a.prize_asset && winner ? a.prize_name : "" }, "", "Winner");
    let list = []; try { list = JSON.parse(s.servers); } catch (e) {}
    for (const t of Array.isArray(list) ? list : []) { try { await discord(env, b, `/channels/${t.c}/messages`, { method: "POST", body: msg }); } catch (e) { if (e instanceof OutOfCalls || e instanceof RateLimited) break; throw e; } }
    await setState(D, "event_done:" + s.id, now).run();
    if (a && a.prize_asset && a.status === "picked") {
      if (winner) await D.prepare("UPDATE quiz_awards SET results = ?, winner_id = ?, prize_to_id = ?, status = 'check', updated_at = ? WHERE award = ?")
        .bind(JSON.stringify({ queue: rows[1] && rows[1].pts > 0 ? [rows[1].id] : [] }), winner.id, winner.id, now, a.award).run();
      else await D.prepare("UPDATE quiz_awards SET status = 'unclaimed', updated_at = ? WHERE award = ?").bind(now, a.award).run();
    }
  }
}

/* ---------- daily ---------- */
async function daily(env, D, b, now) {
  const e = et(now), day = `${e.y}-${e.m}-${e.d}`;
  if (e.h < 12 || (await getState(D, "prize_check_day")) === day || b.left < 8) return;
  await setState(D, "prize_check_day", day).run();
  const have = await prizeAssets(env, b).catch(() => null), thc = await thcBalance(env, b);
  const warn = [];
  if (have && have.length < LOW.nfts) warn.push(`only ${plural(have.length, "NFT")} (under ${LOW.nfts})`);
  if (thc != null && thc < LOW.thc) warn.push(`only ${thc.toLocaleString("en-US")} THC (under ${LOW.thc.toLocaleString("en-US")})`);
  if (!warn.length) return;
  const admin = await adminId(env, D, b);
  if (admin) await dm(env, b, admin, { content: `⚠️ The prize wallet (marklarprize) has ${warn.join(" and ")}. Top it up so prizes and drawings can go out.` }).catch(() => false);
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
