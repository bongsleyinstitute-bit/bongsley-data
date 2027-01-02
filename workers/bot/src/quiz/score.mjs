/* Scoring quiz answers.

   Solo games (/popquiz): a right answer is 2 points (multiple choice 1, since it can be guessed); lists and Deans are 1 point
   per item named, +1 for naming them all; a price guess within 10% of the fair price is 3 points, within 25% 2, within 50% 1.
   Live events (/quizevent): the first right answer is 2 points, other right answers 1; the 3 closest price guesses get 3, 2, 1. */
import { checkText, checkList, checkDate, parseNumber, checkNames, norm } from "./answers.mjs";

export const SOLO_POINTS = { text: 2, number: 2, date: 2, choice: 1 };
export const PRICE_TIERS = [[0.10, 3], [0.25, 2], [0.50, 1]];

export const sameChoice = (a, b) => norm(a).trim() === norm(b).trim();
export function maxPoints(kind, spec) {
  if (kind === "list") return (spec.items || []).length + 1;
  if (kind === "deans") return (spec.people || []).length + 1;
  if (kind === "price") return PRICE_TIERS[0][1];
  return SOLO_POINTS[kind] || 2;
}

/* One answer in a solo game. Returns { points, right (1/0), got, of, guess, off }. */
export function scoreSolo(kind, spec, answer) {
  if (answer == null || answer === "") return { points: 0, right: 0 };
  if (kind === "price") {
    const guess = parseNumber(answer);
    if (guess == null || !(spec.value > 0)) return { points: 0, right: 0, guess };
    const off = Math.abs(guess - spec.value) / spec.value;
    const tier = PRICE_TIERS.find(([p]) => off <= p + 1e-9);
    const points = tier ? tier[1] : 0;
    return { points, right: points > 0 ? 1 : 0, guess, off };
  }
  if (kind === "list" || kind === "deans") {
    const r = kind === "deans" ? checkNames(answer, spec.people || []) : checkList(answer, spec);
    return { points: r.points, right: r.got > 0 ? 1 : 0, got: r.got, of: r.of };
  }
  if (kind === "choice") { const ok = sameChoice(answer, (spec.ok || [])[0]); return { points: ok ? SOLO_POINTS.choice : 0, right: ok ? 1 : 0 }; }
  const ok = kind === "date" ? checkDate(answer, spec) : checkText(answer, spec);
  return { points: ok ? SOLO_POINTS[kind] || 2 : 0, right: ok ? 1 : 0 };
}

/* All the answers to one live question: [{ discord_id, answer, at }] (any order). Returns them with points and right. */
export function scoreLive(kind, spec, answers) {
  const list = answers.slice().sort((a, b) => a.at - b.at);
  if (kind === "price") {
    const guesses = list.map(a => ({ ...a, guess: parseNumber(a.answer) }));
    const ranked = guesses.filter(g => g.guess != null).sort((a, b) => Math.abs(a.guess - spec.value) - Math.abs(b.guess - spec.value) || a.at - b.at);
    const pts = [3, 2, 1];
    for (const g of guesses) { const i = ranked.indexOf(g); g.points = i >= 0 && i < 3 ? pts[i] : 0; g.right = g.points > 0 ? 1 : null; }
    return { answers: guesses, ranked };
  }
  if (kind === "list" || kind === "deans") {
    for (const a of list) { const r = kind === "deans" ? checkNames(a.answer, spec.people || []) : checkList(a.answer, spec); a.got = r.got; a.of = r.of; a.points = r.points; a.right = r.got > 0 ? 1 : 0; }
    return { answers: list };
  }
  const ok = a => kind === "choice" ? sameChoice(a.answer, (spec.ok || [])[0]) : kind === "date" ? checkDate(a.answer, spec) : checkText(a.answer, spec);
  let first = null;
  for (const a of list) {
    const r = ok(a);
    a.right = r ? 1 : 0;
    a.points = r ? (first ? 1 : 2) : 0;
    if (r && !first) first = a;
  }
  return { answers: list, first };
}
