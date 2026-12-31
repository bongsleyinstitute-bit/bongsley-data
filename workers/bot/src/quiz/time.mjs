/* Eastern time helpers. The quiz week starts Thursday 12:01 AM Eastern (daylight saving handled by the time zone). */
const TZ = "America/New_York";
const fmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short" });
const DAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/* Eastern wall-clock parts for an instant. */
export function et(ms) {
  const p = {}; for (const x of fmt.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second, wd: DAYS[p.weekday] };
}
const pad = n => String(n).padStart(2, "0");
export const dayKey = ms => { const e = et(ms); return `${e.y}-${pad(e.m)}-${pad(e.d)}`; };

/* The instant of an Eastern wall-clock time. */
export function fromEt(y, m, d, h = 0, min = 0) {
  let guess = Date.UTC(y, m - 1, d, h, min);
  for (let i = 0; i < 3; i++) {
    const e = et(guess), shown = Date.UTC(e.y, e.m - 1, e.d, e.h, e.min);
    const want = Date.UTC(y, m - 1, d, h, min);
    if (shown === want) break;
    guess += want - shown;
  }
  return guess;
}
/* Midnight Eastern of the day containing ms, plus n days (as y, m, d). */
function shiftDay(ms, n) { const e = et(ms); const t = new Date(Date.UTC(e.y, e.m - 1, e.d + n)); return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]; }

/* The quiz week containing ms: { key: "2026-12-31" (the Thursday), start, end } */
export function week(ms) {
  const e = et(ms);
  let back = (e.wd - 4 + 7) % 7;                         // days since Thursday
  let [y, m, d] = shiftDay(ms, -back);
  let start = fromEt(y, m, d, 0, 1);
  if (ms < start) { [y, m, d] = shiftDay(ms, -back - 7); start = fromEt(y, m, d, 0, 1); }
  const [y2, m2, d2] = shiftDay(start + 3600e3, 7);
  return { key: `${y}-${pad(m)}-${pad(d)}`, start, end: fromEt(y2, m2, d2, 0, 1) };
}
export const nextWeek = ms => week(week(ms).end + 1000);
export { shiftDay };
