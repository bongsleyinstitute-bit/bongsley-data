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
  `CREATE TABLE IF NOT EXISTS bot_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)`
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
