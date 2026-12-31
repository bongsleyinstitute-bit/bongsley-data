/* The Bongsley database (Cloudflare D1 "bongsley"), shared by the account service (workers/auth) and the
   Discord bot (workers/bot). Tables are made automatically the first time either one runs. */

export const SCHEMA = [
  // ---- accounts (Stage 1) ----
  `CREATE TABLE IF NOT EXISTS users (discord_id TEXT PRIMARY KEY, username TEXT NOT NULL DEFAULT '', listed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  // source: 'verified' = proven with a wallet signature on the site. Later: 'typed' (entered in Discord), 'posted' (found by the bot)
  `CREATE TABLE IF NOT EXISTS wallets (account TEXT PRIMARY KEY, discord_id TEXT NOT NULL, source TEXT NOT NULL, verified_at INTEGER, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS wallets_by_user ON wallets (discord_id)`,
  `CREATE TABLE IF NOT EXISTS challenges (nonce TEXT PRIMARY KEY, discord_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS used_proofs (signature TEXT PRIMARY KEY, used_at INTEGER NOT NULL)`,
  // people who asked not to be listed by the bot (used from Stage 5 on)
  `CREATE TABLE IF NOT EXISTS do_not_list (discord_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '')`,
  // wallets a person removed from their account: never add them back to that person automatically
  `CREATE TABLE IF NOT EXISTS wallet_blocks (account TEXT NOT NULL, discord_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (account, discord_id))`,

  // ---- listing alerts (Stage 3) ----
  // One row per thing someone is watching. kind: 'faded' (one Faded Monsuta card) or 'wax' (any collection, optionally one
  // schema or one template). rule_type: 'any' (any price), 'max' (at or below rule_value WAX each), 'pct' (at or below
  // rule_value % of the card's fair price; Faded only).
  `CREATE TABLE IF NOT EXISTS alert_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT NOT NULL, kind TEXT NOT NULL,
     collection TEXT NOT NULL, schema_name TEXT NOT NULL DEFAULT '', template_id INTEGER NOT NULL DEFAULT 0,
     rule_type TEXT NOT NULL DEFAULT 'any', rule_value REAL, paused INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
     UNIQUE (discord_id, kind, collection, schema_name, template_id))`,
  `CREATE INDEX IF NOT EXISTS alert_rules_by_user ON alert_rules (discord_id)`,
  // How each person gets alerts. method: 'dm', 'webhook' (their own Discord webhook) or 'channel' (a ping in
  // #bongsley-bot-notifications). status: the last delivery problem, shown on the site.
  `CREATE TABLE IF NOT EXISTS alert_settings (discord_id TEXT PRIMARY KEY, method TEXT NOT NULL DEFAULT 'dm', webhook TEXT NOT NULL DEFAULT '',
     paused INTEGER NOT NULL DEFAULT 0, dm_channel TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', status_at INTEGER,
     last_ok_at INTEGER, note_at INTEGER, updated_at INTEGER NOT NULL)`,
  // messages waiting to go out (tests, and alerts that didn't fit in one run)
  `CREATE TABLE IF NOT EXISTS notify_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT NOT NULL, kind TEXT NOT NULL,
     payload TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  // listings already checked (kept a few hours so none is reported twice)
  `CREATE TABLE IF NOT EXISTS alert_seen (sale_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  // small things the bot remembers between runs
  `CREATE TABLE IF NOT EXISTS bot_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,

  // ---- pop quiz (Stage 4) ----
  // Servers using the quiz. global = 1: gets the Bongsley pop quizzes and counts on the cross-server leaderboard.
  // nick / roles = 1: the server allows the weekly Dunce nickname / the Champ and Dunce roles.
  `CREATE TABLE IF NOT EXISTS quiz_servers (guild_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, global INTEGER NOT NULL DEFAULT 1,
     nick INTEGER NOT NULL DEFAULT 1, roles INTEGER NOT NULL DEFAULT 1, paused INTEGER NOT NULL DEFAULT 0, set_by TEXT NOT NULL DEFAULT '',
     updated_at INTEGER NOT NULL)`,
  // The question bank. scope: 'bongsley' (your pop quizzes) or a server's ID (that server's own questions).
  // kind: text, list, date, number, deans (current Deans, read from the server's roles). Price questions are made on the fly.
  // answers: JSON. text/number/date: { ok: [accepted answers], no: [answers that make it wrong] }; list: { items: [[aliases], ...] };
  // deans: { roles: [role names] }.
  `CREATE TABLE IF NOT EXISTS quiz_questions (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, kind TEXT NOT NULL, question TEXT NOT NULL,
     answers TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', seconds INTEGER, active INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0,
     used_at INTEGER, created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS quiz_questions_by_scope ON quiz_questions (scope, active)`,
  // A run of questions: a scheduled session (counts on the leaderboard), or an event started by command (its own scoreboard).
  // scope: 'bongsley' for scheduled sessions, 'event:<id>' for events. servers: JSON list of server IDs, or ["global"] for every quiz server.
  `CREATE TABLE IF NOT EXISTS quiz_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
     servers TEXT NOT NULL, count INTEGER NOT NULL, seconds INTEGER NOT NULL, gap INTEGER NOT NULL, starts_at INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'planned', prize INTEGER NOT NULL DEFAULT 0, prize_name TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  // One question of a session. The question is picked when it opens. answer: JSON of what counts (copied when asked).
  `CREATE TABLE IF NOT EXISTS quiz_rounds (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, pos INTEGER NOT NULL, scope TEXT NOT NULL,
     question_id INTEGER, kind TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', answer TEXT NOT NULL DEFAULT '{}', note TEXT NOT NULL DEFAULT '',
     opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL, opened INTEGER NOT NULL DEFAULT 0, revealed INTEGER NOT NULL DEFAULT 0, week TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS quiz_rounds_due ON quiz_rounds (revealed, opens_at)`,
  // where each round was posted (one message per server)
  `CREATE TABLE IF NOT EXISTS quiz_posts (round_id INTEGER NOT NULL, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL DEFAULT '',
     revealed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (round_id, guild_id))`,
  // answers: one per person per round. at = when Discord received it. points and right (1 right or partly right, 0 wrong) are set at the reveal.
  `CREATE TABLE IF NOT EXISTS quiz_answers (round_id INTEGER NOT NULL, discord_id TEXT NOT NULL, guild_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
     answer TEXT NOT NULL, at INTEGER NOT NULL, points INTEGER, right INTEGER, PRIMARY KEY (round_id, discord_id))`,
  `CREATE INDEX IF NOT EXISTS quiz_answers_by_user ON quiz_answers (discord_id)`,
  // where to send a prize: a wallet typed with /wallet (or the person's verified wallet from the site)
  `CREATE TABLE IF NOT EXISTS quiz_players (discord_id TEXT PRIMARY KEY, prize_wallet TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)`,
  // Prizes: one per week (award 'week:<Thursday>') and one per event with a prize ('event:<id>').
  // status: picked (reserved for it), awaiting_wallet (winner has 48 hours to add a wallet), sending, sent, unclaimed, none (no prize left)
  `CREATE TABLE IF NOT EXISTS quiz_awards (award TEXT PRIMARY KEY, prize_asset TEXT NOT NULL DEFAULT '', prize_name TEXT NOT NULL DEFAULT '',
     winner_id TEXT NOT NULL DEFAULT '', dunce_id TEXT NOT NULL DEFAULT '', prize_to_id TEXT NOT NULL DEFAULT '', prize_wallet TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'none', deadline INTEGER, tries INTEGER NOT NULL DEFAULT 0, tx TEXT NOT NULL DEFAULT '', results TEXT NOT NULL DEFAULT '',
     done_servers TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL DEFAULT 0)`,
  // nicknames changed for the week ("Dunce Cap Wearer"), so they can be put back
  `CREATE TABLE IF NOT EXISTS quiz_nicks (guild_id TEXT NOT NULL, discord_id TEXT NOT NULL, old_nick TEXT, until INTEGER NOT NULL, PRIMARY KEY (guild_id, discord_id))`,
  // "Report this question"
  `CREATE TABLE IF NOT EXISTS quiz_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, round_id INTEGER NOT NULL, discord_id TEXT NOT NULL, name TEXT NOT NULL,
     note TEXT NOT NULL, at INTEGER NOT NULL)`
];

// columns added after the first version (adding one that already exists just fails quietly)
export const MIGRATIONS = [
  `ALTER TABLE wallets ADD COLUMN public INTEGER NOT NULL DEFAULT 1`   // 1 = shown on the trading list (if the person is listed)
];

const ready = new WeakMap();
export function db(env) {
  let p = ready.get(env.DB);
  if (!p) {
    p = env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)))
      .then(async () => { for (const m of MIGRATIONS) { try { await env.DB.prepare(m).run(); } catch (e) { /* already there */ } } })
      .catch(e => { ready.delete(env.DB); throw e; });
    ready.set(env.DB, p);
  }
  return p.then(() => env.DB);
}

// limits per person (to stay well inside Cloudflare's free plan)
export const LIMITS = { faded: 100, wax: 20 };
