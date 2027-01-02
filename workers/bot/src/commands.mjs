/* The bot's slash commands: /help, /alerts, /price, /trader. Discord shows these to everyone in a server
   that has the bot. Replies about someone's own settings are only visible to them. */
import { db, LIMITS } from "../../shared/schema.mjs";
import { reply, update, button, linkButton, row, SITE } from "./discord.mjs";
import { loadCards, searchCards, choiceName, confLabel, confReason, fmtW, imgUrl } from "./cards.mjs";
import { QUIZ_COMMANDS, quizComponent, quizModal, leaderboard, wallet, quizCmd, quizEventCmd, bongsleyCmd } from "./quiz/commands.mjs";
import { popquiz } from "./quiz/solo.mjs";

const OPT = { STRING: 3, USER: 6 };
// guild (0) and the bot's own DMs (1); installed to servers only
const WHERE = { integration_types: [0], contexts: [0, 1] };
export const COMMANDS = [
  { name: "help", description: "What the Bongsley bot can do", ...WHERE },
  { name: "alerts", description: "See, pause or test your listing alerts", ...WHERE },
  { name: "price", description: "Fair price, confidence and cheapest listing for a Faded Monsuta card", ...WHERE,
    options: [{ type: OPT.STRING, name: "card", description: "Card name or template number", required: true, autocomplete: true, max_length: 80 }] },
  { name: "trader", description: "Wallets someone shares on the Bongsley Trading List", ...WHERE,
    options: [{ type: OPT.USER, name: "user", description: "A Discord member" },
      { type: OPT.STRING, name: "wallet", description: "A WAX wallet name", max_length: 12 }] },
  ...QUIZ_COMMANDS
];

const ALERT_PAGES = [linkButton("Faded alerts", SITE + "/tools/faded-alerts/"), linkButton("WAX alerts", SITE + "/tools/wax-alerts/")];
const userOf = i => (i.member && i.member.user) || i.user || {};
const opt = (i, name) => { const o = ((i.data && i.data.options) || []).find(x => x.name === name); return o ? o.value : undefined; };

export async function handle(i, env, deps = {}) {
  if (i.type === 2) {
    const name = i.data && i.data.name;
    if (name === "help") return help();
    if (name === "alerts") return alerts(i, env, false);
    if (name === "price") return price(i, deps);
    if (name === "trader") return trader(i, env);
    if (name === "popquiz") return popquiz(i, env);
    if (name === "quizevent") return quizEventCmd(i, env);
    if (name === "leaderboard") return leaderboard(i, env);
    if (name === "wallet") return wallet(i, env);
    if (name === "quiz") return quizCmd(i, env);
    if (name === "bongsley") return bongsleyCmd(i, env);
    return reply("I don't know that command yet.", { ephemeral: true });
  }
  if (i.type === 3) {
    const id = String((i.data && i.data.custom_id) || "");
    if (/^q[a-z]*:/.test(id)) { const r = await quizComponent(i, env, deps); if (r) return r; }
    return component(i, env);
  }
  if (i.type === 4) return autocomplete(i);
  if (i.type === 5) {
    const id = String((i.data && i.data.custom_id) || "");
    if (/^q[a-z]*:/.test(id)) { const r = await quizModal(i, env, deps); if (r) return r; }
  }
  return reply("Sorry, I didn't understand that.", { ephemeral: true });
}

function help() {
  return reply([
    "**The Bongsley bot** · tools from The Bongsley Institute for High Learning",
    "• `/price` · a Faded Monsuta card's fair price, how sure that price is, and the cheapest listing right now",
    "• `/alerts` · your listing alerts. Set them up on the site: pick cards or collections and a price, and I'll message you when one is listed.",
    "• `/trader` · the wallets someone shares on the Trading List (only people who chose to be on it)",
    "• `/popquiz` · 6 questions about Faded Monsuta, the Hemp Paper and The Bongsley Institute, once every 6 hours, just for you (server owners choose who can play with `/quiz players`). Weekly leaderboard, prizes and THC drawings. `/leaderboard` shows the scores, `/wallet` sets where a prize goes. Server owners: `/quiz setup` for results posts and roles, `/quizevent` for a quiz everyone here plays at once.",
    "",
    `Tools: <${SITE}>  ·  Privacy: <${SITE}/privacy/>`,
    "The bot and the Institute's staff will never ask for your keys, passwords or seed phrase."
  ].join("\n"), { ephemeral: true, components: [row(...ALERT_PAGES, linkButton("All tools", SITE + "/"))] });
}

/* ---------- /alerts ---------- */
async function alertsView(env, id) {
  const D = await db(env);
  const counts = await D.prepare("SELECT kind, COUNT(*) AS n, SUM(paused) AS p FROM alert_rules WHERE discord_id = ? GROUP BY kind").bind(id).all();
  const s = await D.prepare("SELECT method, paused, status, last_ok_at FROM alert_settings WHERE discord_id = ?").bind(id).first();
  const by = {}; for (const r of counts.results || []) by[r.kind] = r;
  const f = by.faded || { n: 0, p: 0 }, w = by.wax || { n: 0, p: 0 };
  if (!f.n && !w.n) {
    return { content: "You don't have any listing alerts yet. Sign in with Discord on the site, pick cards or a collection and a price, and I'll message you when a match is listed.", components: [row(...ALERT_PAGES)] };
  }
  const how = { dm: "a DM from me", webhook: "your webhook", channel: "a ping in #bongsley-bot-notifications" }[(s && s.method) || "dm"];
  const paused = !!(s && s.paused);
  const lines = [
    `**Your listing alerts**: ${f.n} Faded card${f.n === 1 ? "" : "s"} (of ${LIMITS.faded})${f.p ? `, ${f.p} paused` : ""} · ${w.n} WAX alert${w.n === 1 ? "" : "s"} (of ${LIMITS.wax})${w.p ? `, ${w.p} paused` : ""}`,
    paused ? "⏸️ **All alerts are paused.**" : "✅ Alerts are on. Listings are checked every minute.",
    `They arrive as ${how}.` + (s && s.last_ok_at ? ` Last one delivered <t:${Math.floor(s.last_ok_at / 1000)}:R>.` : ""),
  ];
  if (s && s.status) lines.push("⚠️ " + s.status);
  return { content: lines.join("\n"), components: [row(paused ? button("Resume all", "alerts:resume", 3) : button("Pause all", "alerts:pause", 4), button("Send me a test", "alerts:test", 1)), row(...ALERT_PAGES)] };
}
async function alerts(i, env) {
  const v = await alertsView(env, String(userOf(i).id));
  return reply(v.content, { ephemeral: true, components: v.components });
}
async function component(i, env) {
  const id = String(userOf(i).id), what = (i.data && i.data.custom_id) || "";
  const D = await db(env), now = Date.now();
  if (what === "alerts:pause" || what === "alerts:resume") {
    await D.prepare("INSERT OR IGNORE INTO alert_settings (discord_id, updated_at) VALUES (?, ?)").bind(id, now).run();
    await D.prepare("UPDATE alert_settings SET paused = ?, updated_at = ? WHERE discord_id = ?").bind(what === "alerts:pause" ? 1 : 0, now, id).run();
    const v = await alertsView(env, id);
    return update(v.content, { components: v.components });
  }
  if (what === "alerts:test") {
    const waiting = await D.prepare("SELECT 1 AS x FROM notify_queue WHERE discord_id = ? AND kind = 'test'").bind(id).first();
    if (!waiting) {
      await D.prepare("INSERT OR IGNORE INTO alert_settings (discord_id, updated_at) VALUES (?, ?)").bind(id, now).run();
      await D.prepare("INSERT INTO notify_queue (discord_id, kind, payload, created_at) VALUES (?, 'test', '{}', ?)").bind(id, now).run();
    }
    return reply(waiting ? "A test is already on its way." : "A test is on its way. It should arrive within a minute, the same way your alerts do.", { ephemeral: true });
  }
  return reply("That button has expired. Try `/alerts` again.", { ephemeral: true });
}

/* ---------- /price ---------- */
async function autocomplete(i) {
  const focused = ((i.data && i.data.options) || []).find(o => o.focused);
  const data = await loadCards(null);
  const choices = searchCards(data, focused ? focused.value : "").map(c => ({ name: choiceName(c), value: String(c.id) }));
  return { type: 8, data: { choices } };
}
async function cheapestListing(id, fetcher) {
  // one quick look at the market; if it's slow the reply goes without it (Discord needs an answer within 3 seconds)
  try {
    const r = await fetcher("https://wax.api.atomicassets.io/atomicmarket/v1/sales?collection_name=fadedmonsuta&template_id=" + id + "&state=1&symbol=WAX&sort=price&order=asc&limit=10",
      { headers: { accept: "application/json" }, signal: AbortSignal.timeout(1500) });
    if (!r.ok) return undefined;
    const j = await r.json();
    for (const s of (j && j.data) || []) {
      if (!s.price || s.price.token_symbol !== "WAX" || !s.assets || !s.assets.length) continue;
      if (!s.assets.every(a => a.template && String(a.template.template_id) === String(id))) continue;
      const total = Number(s.price.amount) / 10 ** Number(s.price.token_precision);
      return { per: total / s.assets.length, copies: s.assets.length, sale: String(s.sale_id) };
    }
    return null;
  } catch (e) { return undefined; }
}
async function price(i, deps) {
  const raw = String(opt(i, "card") || "").trim();
  const data = await loadCards(null);
  if (!data) return reply("The card list couldn't be loaded right now. Please try again in a minute.", { ephemeral: true });
  let c = /^\d+$/.test(raw) ? data.byId.get(Number(raw)) : null;
  if (!c) c = searchCards(data, raw)[0];
  if (!c) return reply(`I couldn't find a Faded Monsuta card called "${raw.slice(0, 60)}". Start typing and pick one from the list.`, { ephemeral: true });
  const l = await cheapestListing(c.id, deps.fetch || fetch);
  const board = SITE + "/tools/prices/?card=" + c.id;
  const fields = [];
  if (c.typ != null) fields.push({ name: "Fair price", value: `**${fmtW(c.typ)}**\nusually ${fmtW(c.low).replace(" WAX", "")} – ${fmtW(c.high)}`, inline: true });
  fields.push({ name: "Confidence: " + confLabel(c), value: confReason(c).replace(/^./, x => x.toUpperCase()), inline: true });
  fields.push({ name: "Cheapest listing", value: l === undefined ? "Couldn't check right now" : l ? `[${fmtW(l.per)}${l.copies > 1 ? " each (" + l.copies + " copies)" : ""}](https://wax.atomichub.io/market/sale/wax-mainnet/${l.sale})` : "None listed", inline: true });
  const embed = { title: c.name, url: board, description: [c.rarity, c.set, "Template " + c.id].filter(Boolean).join(" · "), fields, color: 0x9b6bff,
    footer: { text: "Bongsley Price Board · fair prices worked out once a day from past sales" } };
  const img = imgUrl(c.img); if (img) embed.thumbnail = { url: img };
  return reply("", { embeds: [embed], components: [row(linkButton("Sales history and chart", board))] });
}

/* ---------- /trader ---------- */
async function trader(i, env) {
  const D = await db(env), target = opt(i, "user"), wallet = String(opt(i, "wallet") || "").trim().toLowerCase();
  let owner = null;
  if (target) owner = String(target);
  else if (wallet) {
    if (!/^[a-z1-5.]{1,12}$/.test(wallet)) return reply("That isn't a WAX wallet name.", { ephemeral: true });
    const w = await D.prepare("SELECT w.discord_id AS id FROM wallets w JOIN users u ON u.discord_id = w.discord_id WHERE w.account = ? AND u.listed = 1 AND w.public = 1").bind(wallet).first();
    if (!w) return reply(`**${wallet}** isn't on the Trading List. People add their own wallets at <${SITE}/account/>.`);
    owner = w.id;
  } else owner = String(userOf(i).id);
  const rows = await D.prepare("SELECT u.username AS name, w.account AS account, w.source AS source FROM users u JOIN wallets w ON w.discord_id = u.discord_id WHERE u.discord_id = ? AND u.listed = 1 AND w.public = 1 ORDER BY w.account").bind(owner).all();
  const list = rows.results || [];
  if (!list.length) {
    const self = owner === String(userOf(i).id);
    return reply(self ? `You're not on the Trading List yet. Link your wallets and choose to be listed at <${SITE}/account/>.` : `<@${owner}> isn't on the Trading List.`, { ephemeral: self });
  }
  const ws = list.map(r => `\`${r.account}\`${r.source === "verified" ? " ✅" : ""}`).join(", ");
  return reply(`**${list[0].name}** (<@${owner}>) on the Trading List: ${ws}\n-# ✅ = proven with a wallet signature. Full list: <${SITE}/traders/>`);
}
