/* Test stand-in for Cloudflare's D1 database (an in-memory SQLite database). Used by the workers' tests only. */
import { DatabaseSync } from "node:sqlite";

export function fakeD1() {
  const sql = new DatabaseSync(":memory:");
  let queries = 0;
  const stmt = (q, args = []) => ({
    _q: q, _a: args,
    bind: (...a) => stmt(q, a),
    first: async () => { queries++; const r = sql.prepare(q).get(...args); return r === undefined ? null : { ...r }; },
    all: async () => { queries++; return { results: sql.prepare(q).all(...args).map(r => ({ ...r })) }; },
    run: async () => { queries++; const r = sql.prepare(q).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; }
  });
  return {
    _sql: sql,
    get queries() { return queries; },
    resetCount() { queries = 0; },
    prepare: q => stmt(q),
    batch: async list => {
      queries++;
      sql.exec("BEGIN");
      try { const out = []; for (const s of list) { const r = sql.prepare(s._q).run(...s._a); out.push({ success: true, meta: { changes: Number(r.changes) } }); } sql.exec("COMMIT"); return out; }
      catch (e) { sql.exec("ROLLBACK"); throw e; }
    }
  };
}
