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
  // Prizes: the week's NFTs (award 'week:<Thursday>', all to first place), the THC drawings ('d1500:<Thursday>', 'd1000:<Thursday>')
  // and events with a prize ('event:<id>'). prize_asset: NFT asset IDs separated by commas, or "THC:1500" for tokens.
  // status: picked (reserved), check (multi-account checks next), review (held for the admin), approved, awaiting_wallet
  // (48 hours to add a wallet), ready (GitHub sends it), sending, sent_new/sent, send_failed/failed, unclaimed, none
  `CREATE TABLE IF NOT EXISTS quiz_awards (award TEXT PRIMARY KEY, prize_asset TEXT NOT NULL DEFAULT '', prize_name TEXT NOT NULL DEFAULT '',
     winner_id TEXT NOT NULL DEFAULT '', dunce_id TEXT NOT NULL DEFAULT '', prize_to_id TEXT NOT NULL DEFAULT '', prize_wallet TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'none', deadline INTEGER, tries INTEGER NOT NULL DEFAULT 0, tx TEXT NOT NULL DEFAULT '', results TEXT NOT NULL DEFAULT '',
     done_servers TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL DEFAULT 0)`,
  // nicknames changed for the week ("Dunce Cap Wearer"), so they can be put back
  `CREATE TABLE IF NOT EXISTS quiz_nicks (guild_id TEXT NOT NULL, discord_id TEXT NOT NULL, old_nick TEXT, until INTEGER NOT NULL, PRIMARY KEY (guild_id, discord_id))`,
  // "Report this question"
  `CREATE TABLE IF NOT EXISTS quiz_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, round_id INTEGER NOT NULL, discord_id TEXT NOT NULL, name TEXT NOT NULL,
     note TEXT NOT NULL, at INTEGER NOT NULL)`,

  // ---- pop quiz, solo games (Jan 2027) ----
  // One game: a player's 6 questions, once per 6-hour window (test = 1: a practice game that counts nowhere).
  // state: asking (question pos is showing since shown_at), pause (answer shown; next question at next_at), done.
  // token: the latest Discord interaction token for the player's private game message (valid 15 minutes), so the bot can
  // show the next question or "time's up" by itself.
  `CREATE TABLE IF NOT EXISTS quiz_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT NOT NULL, guild_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
     week TEXT NOT NULL, win_start INTEGER NOT NULL, day TEXT NOT NULL, started_at INTEGER NOT NULL, test INTEGER NOT NULL DEFAULT 0,
     style TEXT NOT NULL DEFAULT 'normal', seconds INTEGER NOT NULL, pause INTEGER NOT NULL, count INTEGER NOT NULL,
     pos INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'asking', shown_at INTEGER, next_at INTEGER, token TEXT NOT NULL DEFAULT '', token_at INTEGER,
     points INTEGER NOT NULL DEFAULT 0, time_ms INTEGER NOT NULL DEFAULT 0, answered INTEGER NOT NULL DEFAULT 0, rights INTEGER NOT NULL DEFAULT 0,
     asked INTEGER NOT NULL DEFAULT 0, shared INTEGER NOT NULL DEFAULT 0, finished_at INTEGER)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS quiz_runs_once ON quiz_runs (discord_id, win_start) WHERE test = 0`,
  `CREATE INDEX IF NOT EXISTS quiz_runs_by_week ON quiz_runs (week, discord_id)`,
  `CREATE INDEX IF NOT EXISTS quiz_runs_due ON quiz_runs (state)`,
  // the questions of one game. question_id: from the bank (or null); card_id: price questions. spec: what counts (JSON).
  // choices: multiple-choice options in the order shown. took_ms: time to answer (the full time if it ran out).
  `CREATE TABLE IF NOT EXISTS quiz_run_q (run_id INTEGER NOT NULL, pos INTEGER NOT NULL, question_id INTEGER, card_id INTEGER, topic TEXT NOT NULL DEFAULT '',
     kind TEXT NOT NULL, question TEXT NOT NULL, spec TEXT NOT NULL, choices TEXT, note TEXT NOT NULL DEFAULT '', img TEXT NOT NULL DEFAULT '',
     answer TEXT, at INTEGER, took_ms INTEGER, points INTEGER, right INTEGER, PRIMARY KEY (run_id, pos))`,
  `CREATE INDEX IF NOT EXISTS quiz_run_q_by_question ON quiz_run_q (question_id)`,
  // Each week's style and prizes. style: normal, open (open-book: more time) or lightning. prizes: JSON [{ id, tpl, name }]
  // chosen on the site's Quiz Prizes page (source 'admin') or picked at random 24 hours before the week (source 'random').
  `CREATE TABLE IF NOT EXISTS quiz_weeks (week TEXT PRIMARY KEY, style TEXT NOT NULL DEFAULT 'normal', seconds INTEGER, pause INTEGER,
     prizes TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0)`,
  // when each player joined each server (from Discord, when they play), for the multi-account checks
  `CREATE TABLE IF NOT EXISTS quiz_members (guild_id TEXT NOT NULL, discord_id TEXT NOT NULL, joined_at INTEGER, seen_at INTEGER NOT NULL, PRIMARY KEY (guild_id, discord_id))`
];

// columns added after the first version (adding one that already exists just fails quietly)
export const MIGRATIONS = [
  `ALTER TABLE wallets ADD COLUMN public INTEGER NOT NULL DEFAULT 1`,   // 1 = shown on the trading list (if the person is listed)
  `ALTER TABLE quiz_servers ADD COLUMN host_role TEXT NOT NULL DEFAULT ''`,   // a role allowed to start quiz events (besides Manage Server)
  `ALTER TABLE quiz_reports ADD COLUMN question TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE quiz_awards ADD COLUMN flags TEXT NOT NULL DEFAULT ''`,       // multi-account check results (for the admin's review)
  `ALTER TABLE quiz_servers ADD COLUMN player_role TEXT NOT NULL DEFAULT ''`  // the role that may play /popquiz here (besides Manage Server)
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
