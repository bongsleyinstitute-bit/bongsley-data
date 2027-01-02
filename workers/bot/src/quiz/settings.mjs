/* Pop quiz settings (changed with /bongsley schedule and /bongsley week), the 6-hour play windows and each week's style. */
import { discord } from "../discord.mjs";
import { fromEt, shiftDay } from "./time.mjs";

// every: hours per play window; firstHour: when the first window of the day starts (Eastern); count: questions per game;
// mix: how many of each group per game; seconds/pause: answer time and the pause after each answer in a regular week;
// open / lightning: the same for open-book and lightning weeks; minAccountDays: prizes for newer Discord accounts are held for review.
export const DEFAULTS = { paused: false, every: 6, firstHour: 0, count: 6, mix: { price: 3, hemp: 2, bongsley: 1 }, seconds: 45, pause: 15,
  open: { seconds: 120, pause: 15 }, lightning: { seconds: 15, pause: 10 }, minAccountDays: 30 };
// the weekly THC drawings: everyone with enough plays (games with at least one answer) that week is entered. One win each:
// the 1,500 is drawn first, then the 1,000 from everyone else.
export const DRAWS = [{ key: "d1500", amount: 1500, plays: 10, days: 7, label: "1,500 THC drawing (a 7-day streak and 10+ games)" },
  { key: "d1000", amount: 1000, plays: 7, days: 0, label: "1,000 THC drawing (7+ games)" }];
export const THC = { contract: "token.faded", symbol: "THC" };
// a game counts toward games played, days, streaks and the drawings only if at least 2/3 of its questions got an answer (4 of 6)
export const counts = (answered, count) => answered * 3 >= count * 2;
export const COUNTS_SQL = "(answered * 3 >= count * 2)";
export const needed = count => Math.ceil(count * 2 / 3);
export const STYLES = { normal: "Regular week", open: "📖 Open-book week: look things up if you like", lightning: "⚡ Lightning week: no time to look anything up" };
const KEY = "quiz_settings2";

export const getState = async (D, k) => { const r = await D.prepare("SELECT v FROM bot_state WHERE k = ?").bind(k).first(); return r ? r.v : null; };
export const setState = (D, k, v) => D.prepare("INSERT INTO bot_state (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(k, String(v));

export async function getSettings(D) {
  let s = {}; try { s = JSON.parse((await getState(D, KEY)) || "{}"); } catch (e) {}
  return { ...DEFAULTS, ...s, mix: { ...DEFAULTS.mix, ...(s.mix || {}) }, open: { ...DEFAULTS.open, ...(s.open || {}) }, lightning: { ...DEFAULTS.lightning, ...(s.lightning || {}) } };
}
export async function saveSettings(D, s) { await setState(D, KEY, JSON.stringify(s)).run(); }

/* The Institute's admin: the owner of The Bongsley Institute's server (remembered once found). */
export async function adminId(env, D, b) {
  const known = await getState(D, "admin_id");
  if (known) return known;
  if (!env.HOME_GUILD_ID || !b) return null;
  const r = await discord(env, b, `/guilds/${env.HOME_GUILD_ID}`);
  if (!r.ok || !r.data || !r.data.owner_id) return null;
  await setState(D, "admin_id", r.data.owner_id).run();
  return r.data.owner_id;
}

/* The play window containing `now`: { start, end }. Windows start every `every` hours from `firstHour` Eastern each day. */
export function windowAt(s, now) {
  const hours = []; for (let h = s.firstHour % s.every; h < 24; h += s.every) hours.push(h);
  const starts = [];
  for (const d of [-1, 0, 1]) { const [y, m, dd] = shiftDay(now, d); for (const h of hours) starts.push(fromEt(y, m, dd, h, 0)); }
  starts.sort((a, b) => a - b);
  let start = starts[0], end = starts[starts.length - 1];
  for (const t of starts) { if (t <= now) start = t; else { end = t; break; } }
  return { start, end };
}

/* A week's style: { style, seconds, pause, label } (set with /bongsley week or on the Quiz Prizes page). */
export async function weekStyle(D, s, wkKey) {
  const w = await D.prepare("SELECT style, seconds, pause FROM quiz_weeks WHERE week = ?").bind(wkKey).first();
  const style = w && STYLES[w.style] ? w.style : "normal";
  const base = style === "open" ? s.open : style === "lightning" ? s.lightning : { seconds: s.seconds, pause: s.pause };
  return { style, seconds: (w && w.seconds) || base.seconds, pause: (w && w.pause != null ? w.pause : null) ?? base.pause, label: STYLES[style] };
}
