/* The quiz question file format (used by the site's Quiz Questions page to import and export).

   Question: What does THC stand for?
   Type: text                 text, list, date, number or deans (text is the default)
   Answer: Tetra Hydrinium Credits | Tetra Hydrinium     any of these counts (separate with | )
   Not: tank | attacker       optional: if the reply names one of these, it's wrong
   Item: Draw                 list questions: one Item line per thing to name, spellings separated by |
   Roles: admin | Meditating Monsuta     deans questions: the roles that make someone a Dean
   Seconds: 120               optional: how long people have to answer
   Source: Hemp Paper         optional: shown after the answer

   Each "Question:" line starts a new question. Lines starting with # are notes and are ignored. */
export const KINDS = ["text", "list", "date", "number", "deans"];
const split = v => v.split("|").map(x => x.trim()).filter(Boolean);

export function parseBank(text) {
  const out = [], errors = [];
  let q = null, startLine = 0;
  const finish = () => {
    if (!q) return;
    const where = `Question starting on line ${startLine}`;
    if (!q.question) errors.push(`${where}: the question is empty.`);
    else if (q.question.length > 500) errors.push(`${where}: the question is longer than 500 characters.`);
    else if (!KINDS.includes(q.kind)) errors.push(`${where}: Type must be one of ${KINDS.join(", ")}.`);
    else if (q.kind === "list" && q.items.length < 2) errors.push(`${where}: a list question needs at least 2 Item lines.`);
    else if (q.kind === "deans" && !q.roles.length) errors.push(`${where}: a deans question needs a Roles line.`);
    else if (["text", "number", "date"].includes(q.kind) && !q.ok.length) errors.push(`${where}: it needs an Answer line.`);
    else if (q.kind === "number" && !q.ok.every(x => /^-?\d+(\.\d+)?$/.test(x))) errors.push(`${where}: a number question's Answer must be a number.`);
    else if (q.kind === "date" && !/^\d{4}-\d{1,2}-\d{1,2}$/.test(q.ok[0])) errors.push(`${where}: write a date answer as year-month-day, like 2022-10-04.`);
    else if (q.seconds != null && !(q.seconds >= 20 && q.seconds <= 600)) errors.push(`${where}: Seconds must be from 20 to 600.`);
    else out.push(toRow(q));
    q = null;
  };
  String(text || "").replace(/\r/g, "").split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = line.match(/^([A-Za-z]+)\s*:\s*(.*)$/);
    if (!m) { if (q && q.last === "question") { q.question += " " + line; return; } errors.push(`Line ${i + 1}: expected something like "Question:" or "Answer:".`); return; }
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === "question") { finish(); q = { question: val, kind: "text", ok: [], no: [], items: [], roles: [], seconds: null, source: "", last: "question" }; startLine = i + 1; return; }
    if (!q) { errors.push(`Line ${i + 1}: put a "Question:" line first.`); return; }
    q.last = key;
    if (key === "type") q.kind = val.toLowerCase();
    else if (key === "answer" || key === "answers") q.ok.push(...split(val));
    else if (key === "not") q.no.push(...split(val));
    else if (key === "item") { const a = split(val); if (a.length) q.items.push(a); }
    else if (key === "roles" || key === "role") q.roles.push(...split(val));
    else if (key === "seconds") q.seconds = Number(val);
    else if (key === "source") q.source = val.slice(0, 80);
    else errors.push(`Line ${i + 1}: "${m[1]}:" isn't a known label.`);
  });
  finish();
  return { questions: out, errors };
}
function toRow(q) {
  const answers = q.kind === "list" ? { items: q.items } : q.kind === "deans" ? { roles: q.roles } : { ok: q.ok, no: q.no };
  return { kind: q.kind, question: q.question.trim(), answers, source: q.source, seconds: q.seconds };
}
/* back to text (for "Download questions") */
export function bankText(rows) {
  return rows.map(r => {
    const a = typeof r.answers === "string" ? JSON.parse(r.answers) : r.answers, lines = [`Question: ${r.question}`];
    if (r.kind !== "text") lines.push(`Type: ${r.kind}`);
    if (a.ok && a.ok.length) lines.push(`Answer: ${a.ok.join(" | ")}`);
    if (a.no && a.no.length) lines.push(`Not: ${a.no.join(" | ")}`);
    for (const it of a.items || []) lines.push(`Item: ${it.join(" | ")}`);
    if (a.roles && a.roles.length) lines.push(`Roles: ${a.roles.join(" | ")}`);
    if (r.seconds) lines.push(`Seconds: ${r.seconds}`);
    if (r.source) lines.push(`Source: ${r.source}`);
    return lines.join("\n");
  }).join("\n\n") + "\n";
}
/* the accepted answer, written out for the reveal */
export function answerText(kind, a) {
  if (kind === "list" || kind === "deans") return (a.items || []).map(x => x[0]).join(", ");
  if (kind === "date") { const [y, m, d] = a.ok[0].split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }); }
  return (a.ok || [])[0] || "";
}
