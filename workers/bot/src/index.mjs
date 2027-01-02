/* The Bongsley Discord bot: https://bot.bongsleyinstitute.com
   - Slash commands (/help, /alerts, /price, /trader): Discord sends each one here as a signed request.
   - Listing alerts: checked every minute by a Cloudflare schedule (see alerts.mjs).
   It never stays connected to Discord, so it shows as offline in member lists; commands and alerts still work.

   Settings in wrangler.toml (not secret): DISCORD_APP_ID, DISCORD_PUBLIC_KEY, HOME_GUILD_ID.
   Secret (in Cloudflare only, never in this repository): DISCORD_BOT_TOKEN.
   Shares the "bongsley" database with the account service (tables in ../shared/schema.mjs).
   Built and deployed by .github/workflows/deploy-workers.yml (tests run first). */
import { db } from "../../shared/schema.mjs";
import { verifyRequest, jsonResponse, discord, budget, OutOfCalls, RateLimited } from "./discord.mjs";
import { COMMANDS, handle } from "./commands.mjs";
import { runAlerts } from "./alerts.mjs";
import { runQuiz, quizNeedsCalls } from "./quiz/engine.mjs";
import { runAwards } from "./quiz/awards.mjs";

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/interactions" && req.method === "POST") return interactions(req, env, ctx);
    if (url.pathname === "/" && req.method === "GET") return new Response("The Bongsley Institute's Discord bot. Tools: https://bongsleyinstitute.com", { headers: { "content-type": "text/plain; charset=utf-8" } });
    return new Response("Not found", { status: 404 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env).catch(e => console.log("tick failed", e && e.stack || e)));
  }
};

async function interactions(req, env, ctx) {
  let body = null;
  try { body = await verifyRequest(req, env.DISCORD_PUBLIC_KEY); } catch (e) { console.log("verify", e.message); }
  if (body === null) return new Response("Bad signature", { status: 401 });
  let i; try { i = JSON.parse(body); } catch (e) { return new Response("Bad request", { status: 400 }); }
  if (i.type === 1) return jsonResponse({ type: 1 });          // Discord checking the bot is here
  try { return jsonResponse(await handle(i, env, { waitUntil: p => ctx && ctx.waitUntil(p) })); }
  catch (e) {
    console.log("command failed", e && e.stack || e);
    return jsonResponse({ type: 4, data: { content: "Something went wrong on my side. Please try again in a minute.", flags: 64 } });
  }
}

/* Every minute: make sure Discord has the current command list, connect once (Discord asks new bots to),
   send waiting messages and check new listings. */
export async function tick(env, now = Date.now(), opts = {}) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_APP_ID) return { skipped: "no token yet" };
  const b = budget(44), D = await db(env);
  const st = {};
  for (const r of (await D.prepare("SELECT k, v FROM bot_state WHERE k IN ('commands', 'identified')").all()).results || []) st[r.k] = r.v;
  const out = {};
  try {
    const want = await hash(JSON.stringify(COMMANDS));
    if (st.commands !== want) {
      const r = await discord(env, b, `/applications/${env.DISCORD_APP_ID}/commands`, { method: "PUT", body: COMMANDS });
      if (r.ok) await D.prepare("INSERT INTO bot_state (k, v) VALUES ('commands', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(want).run();
      else console.log("registering commands failed", r.status, JSON.stringify(r.data).slice(0, 500));
      out.commands = r.ok ? "registered" : "failed " + r.status;
    }
    if (!st.identified) {
      out.identified = await identifyOnce(env, b);
      if (out.identified === "ok") await D.prepare("INSERT INTO bot_state (k, v) VALUES ('identified', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(String(now)).run();
    }
  } catch (e) { if (!(e instanceof OutOfCalls || e instanceof RateLimited)) throw e; }
  // the quiz needs calls at set seconds, so the listing alerts leave room for it this minute
  const quizOn = await quizActive(D);
  if (quizOn) { try { await runAwards(env, b, now); } catch (e) { console.log("awards failed", e && e.stack || e); } }
  const need = quizOn ? await quizNeedsCalls(env, now) : 0;
  const ab = { left: Math.max(0, b.left - need) }, before = ab.left;
  out.alerts = await runAlerts(env, ab, now);
  b.left -= before - ab.left;
  if (quizOn) out.quiz = await runQuiz(env, b, opts.quiz || {});
  return out;
}
/* Is the quiz in use (any server set up, an event planned, or any games played)? Until then it does nothing at all. */
async function quizActive(D) {
  const r = await D.prepare("SELECT (SELECT COUNT(*) FROM quiz_servers) + (SELECT COUNT(*) FROM quiz_sessions WHERE status IN ('planned', 'running')) + (SELECT COUNT(*) FROM (SELECT 1 FROM quiz_runs LIMIT 1)) AS n").first();
  return !!(r && r.n);
}

async function hash(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].slice(0, 12).map(x => x.toString(16).padStart(2, "0")).join("");
}

/* Discord's guides ask a new bot to connect to its live "Gateway" at least once before sending messages.
   This connects, says who it is, waits for "ready", and hangs up. Only done once. */
async function identifyOnce(env, b) {
  if (b.left <= 0) return "no calls left";
  b.left--;
  let ws;
  try {
    const r = await fetch("https://gateway.discord.gg/?v=10&encoding=json", { headers: { Upgrade: "websocket" } });
    ws = r.webSocket;
    if (!ws) return "no websocket (" + r.status + ")";
    ws.accept();
  } catch (e) { return "connect failed: " + (e && e.message); }
  return await new Promise(resolve => {
    const finish = v => { clearTimeout(t); try { ws.close(1000, "bye"); } catch (e) {} resolve(v); };
    const t = setTimeout(() => finish("timed out"), 15000);
    ws.addEventListener("message", ev => {
      let m; try { m = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data)); } catch (e) { return; }
      if (m.op === 10) ws.send(JSON.stringify({ op: 2, d: { token: env.DISCORD_BOT_TOKEN, intents: 0, properties: { os: "linux", browser: "bongsley", device: "bongsley" } } }));
      else if (m.op === 0 && m.t === "READY") finish("ok");
      else if (m.op === 9) finish("refused");
    });
    ws.addEventListener("close", ev => finish("closed " + (ev && ev.code)));
    ws.addEventListener("error", () => finish("error"));
  });
}
