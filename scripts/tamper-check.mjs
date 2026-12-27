// Daily tamper check: downloads the live site's code files and compares them with the
// fingerprints in data/site-manifest.json. Fails (so GitHub emails you) if anything differs.
// Art and the files the owner edits (site-text.js, dead-wallets-config.js) are not checked.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const SITE = "https://bongsleyinstitute.com/";
const manifest = JSON.parse(await readFile("data/site-manifest.json", "utf8"));
const problems = [];
for (const [path, hashes] of Object.entries(manifest.files)) {
  const res = await fetch(SITE + path + "?check=" + Date.now(), { headers: { "cache-control": "no-cache" } });
  if (res.status !== 200) { problems.push(`${path}: HTTP ${res.status}`); continue; }
  const h = createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex");
  if (!hashes.includes(h)) problems.push(`${path}: changed (fingerprint ${h.slice(0, 12)}…)`);
}
// Pages: Cloudflare adds its own analytics script, so pages are checked for which scripts they load
// (and for any inline script) rather than byte for byte.
for (const [path, expected] of Object.entries(manifest.pages || {})) {
  const res = await fetch(SITE + path + "?check=" + Date.now(), { headers: { "cache-control": "no-cache" } });
  if (res.status !== 200) { problems.push(`${path || "home page"}: HTTP ${res.status}`); continue; }
  const html = await res.text();
  const srcs = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map(m => m[1]).filter(s => !s.startsWith("https://static.cloudflareinsights.com/"));
  const inline = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].filter(m => m[1].trim());
  if (srcs.join("|") !== expected.join("|")) problems.push(`${path || "home page"}: loads different scripts (${srcs.join(", ")})`);
  if (inline.length) problems.push(`${path || "home page"}: has ${inline.length} inline script(s)`);
}
const page = await fetch(SITE + "tools/claim/");
const csp = page.headers.get("content-security-policy") || "";
if (!/script-src 'self'/.test(csp) || !/frame-ancestors 'none'/.test(csp)) problems.push("tools/claim/: security headers missing or changed");
if (problems.length) {
  console.error("TAMPER CHECK FAILED. The live site doesn't match the files Claude delivered:\n- " + problems.join("\n- "));
  console.error("If you just deployed changes Claude made, ask Claude to update data/site-manifest.json. Otherwise follow \"If something goes wrong\" in your security checklist.");
  process.exit(1);
}
console.log(`OK: ${Object.keys(manifest.files).length} files match, security headers present.`);
