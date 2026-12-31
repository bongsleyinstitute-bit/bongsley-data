/* Checking quiz answers. Long or short answers are fine; capitals, punctuation, commas and order don't matter. */

const WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, hundred: 100 };
export function norm(s) {
  return " " + String(s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ")
    .replace(/[^a-z0-9.]+/g, " ").replace(/(^|\s)\.+|\.+(\s|$)/g, " ").split(" ").filter(Boolean)
    .map(w => w in WORDS ? String(WORDS[w]) : w).join(" ") + " ";
}
const numbersIn = n => (n.match(/ -?\d+(?:\.\d+)? /g) || []).map(x => Number(x.trim()));
// does the answer contain this accepted answer as whole words?
export function has(answerNorm, alias) {
  const a = norm(alias);
  if (a.trim() === "") return false;
  if (answerNorm.includes(a)) return true;
  // also without spaces ("sugar wax" = "sugarwax", "atomic hub" = "atomichub")
  const squash = x => x.replace(/ /g, "");
  return a.trim().length >= 4 && squash(answerNorm).includes(squash(a));
}

/* text (and number) questions: right if it contains an accepted answer and none of the "no" answers.
   For a number answer, the reply must contain that number and no other. */
export function checkText(answer, spec) {
  const n = norm(answer);
  if ((spec.no || []).some(x => has(n, x))) return false;
  return (spec.ok || []).some(ok => {
    if (/^\s*-?\d+(\.\d+)?\s*$/.test(ok)) { const nums = numbersIn(n); return nums.length >= 1 && nums.every(x => x === Number(ok)); }
    return has(n, ok);
  });
}

/* list questions: 1 point per item named (each item has several accepted spellings), +1 for naming them all. */
export function checkList(answer, spec) {
  const n = norm(answer), items = spec.items || [];
  const got = items.filter(aliases => aliases.some(a => has(n, a))).length;
  return { got, of: items.length, points: got + (items.length && got === items.length ? 1 : 0) };
}

/* dates: 10/4/2022, 2022-10-04, October 4 2022, Oct 4th, 2022, 4 October 2022 ... */
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
export function parseDate(s) {
  const t = String(s || "").toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, "$1").replace(/,/g, " ");
  let m = t.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (m) return [+m[1], +m[2], +m[3]];
  m = t.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
  if (m) { const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; return [y, +m[1], +m[2]]; }      // US order: month/day/year
  const mon = MONTHS.findIndex(x => new RegExp("\\b" + x).test(t));
  const y = (t.match(/\b(19|20)\d{2}\b/) || [])[0];
  if (mon >= 0 && y) {
    const rest = t.replace(/\b(19|20)\d{2}\b/, " ");
    const d = (rest.match(/\b(\d{1,2})\b/) || [])[1];
    if (d) return [+y, mon + 1, +d];
  }
  return null;
}
export function checkDate(answer, spec) {
  const want = parseDate(spec.ok && spec.ok[0]), got = parseDate(answer);
  return !!(want && got && want.join("-") === got.join("-"));
}

/* number guesses (price questions): the first number in the reply. 1.5k = 1500. */
export function parseNumber(s) {
  const m = String(s || "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?\s*k?/i);
  if (!m) return null;
  let v = parseFloat(m[0]); if (/k/i.test(m[0])) v *= 1000;
  return isFinite(v) ? v : null;
}

/* the current Deans: accept a nickname, display name or username, or a word of 4+ letters from the start of one */
export function checkNames(answer, people) {
  const n = norm(answer), words = n.trim().split(" ").filter(w => w.length >= 3);
  let got = 0;
  for (const p of people) {
    const names = p.names.map(x => norm(x).trim()).filter(Boolean);
    const hit = names.some(full => n.includes(" " + full + " ") || full.split(" ").some(part => part.length >= 4 && words.some(w => w.length >= 4 && part.startsWith(w))));
    if (hit) got++;
  }
  return { got, of: people.length, points: got + (people.length && got === people.length ? 1 : 0) };
}
