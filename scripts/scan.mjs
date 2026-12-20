// Daily Dead Wallet NFTs scan for bongsleyinstitute.com.
// It downloads the tool's own code and settings from the live website, so the scan always matches
// what the website does, then saves the results to data/dead-wallets.json for the page to show.
import fs from "node:fs";
import vm from "node:vm";

const SITE = (process.env.SITE || "https://www.bongsleyinstitute.com").replace(/\/$/, "");
const FILES = ["assets/js/wax.js", "assets/js/dead-wallets-config.js", "assets/js/dead-wallets-engine.js"];
const OUT = "data/dead-wallets.json";

globalThis.window = globalThis;
for (const f of FILES) {
  const res = await fetch(`${SITE}/${f}?t=${Date.now()}`);
  if (!res.ok) throw new Error(`Could not download ${f} from the website (HTTP ${res.status}).`);
  vm.runInThisContext(await res.text(), { filename: f });
}

let last = "";
const started = Date.now();
const result = await window.DeadWallets.scan(window.DEAD_WALLETS_CONFIG, null, msg => {
  const step = msg.split(" · ")[0];
  if (step !== last) { console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${msg}`); last = step; }
});
result.source = "daily";

// Safety checks: never replace good results with a broken scan.
if (!window.DeadWallets.valid(result)) throw new Error("The scan result is incomplete. Keeping yesterday's results.");
if (result.checked < 100) throw new Error(`Only ${result.checked} wallets were checked. Keeping yesterday's results.`);
if (result.failed.length > result.checked * 0.1) throw new Error(`${result.failed.length} wallets could not be checked. Keeping yesterday's results.`);

fs.mkdirSync("data", { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result));
console.log(`Done in ${Math.round((Date.now() - started) / 1000)}s: ${result.assets.length} cards (${result.templates.length} different) in ${result.wallets.length} dead wallets; ${result.checked} wallets checked, ${result.failed.length} failed.`);
