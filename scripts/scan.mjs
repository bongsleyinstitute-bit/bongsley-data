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

// WAX data services sometimes have a bad few minutes (for example HTTP 504, or very slow answers).
// 1) If every service fails one request, wait and try that request again (up to 3 more rounds).
// 2) If a whole scan fails or runs over 22 minutes, wait a minute and start the scan once more.
const W = window.WAX, makeReader = W.createReader;
W.createReader = (signal, onSwitch, start) => {
  const r = makeReader(signal, onSwitch, start);
  return { read: async (...args) => {
    for (let round = 0; ; round++) {
      try { return await r.read(...args); }
      catch (e) {
        if (round >= 3 || e instanceof W.AccountNotFound || e instanceof W.Unsupported || e instanceof W.Cancelled) throw e;
        console.log(`  (all services failed one request: ${e.message}. Trying again in ${15 * (round + 1)}s.)`);
        await W.sleep(15000 * (round + 1), signal);
      }
    }
  } };
};

const started = Date.now();
let result;
for (let attempt = 1; ; attempt++) {
  const ctrl = new AbortController(), limit = setTimeout(() => ctrl.abort(), 22 * 60 * 1000);
  let last = "";
  const t0 = Date.now();
  try {
    result = await window.DeadWallets.scan(window.DEAD_WALLETS_CONFIG, ctrl.signal, msg => {
      const step = msg.split(" · ")[0];
      if (step !== last) { console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${msg}`); last = step; }
    });
    break;
  } catch (e) {
    const why = ctrl.signal.aborted ? "it ran over 22 minutes" : e.message;
    if (attempt >= 2) throw new Error(`The scan failed twice (${why}). Keeping yesterday's results.`);
    console.log(`Scan attempt ${attempt} failed (${why}). Starting again in 60s.`);
    await new Promise(r => setTimeout(r, 60000));
  } finally { clearTimeout(limit); }
}
result.source = "daily";

// Safety checks: never replace good results with a broken scan.
if (!window.DeadWallets.valid(result)) throw new Error("The scan result is incomplete. Keeping yesterday's results.");
if (result.checked < 100) throw new Error(`Only ${result.checked} wallets were checked. Keeping yesterday's results.`);
if (result.failed.length > result.checked * 0.1) throw new Error(`${result.failed.length} wallets could not be checked. Keeping yesterday's results.`);

fs.mkdirSync("data", { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result));
console.log(`Done in ${Math.round((Date.now() - started) / 1000)}s: ${result.assets.length} cards (${result.templates.length} different) in ${result.wallets.length} dead wallets; ${result.checked} wallets checked, ${result.failed.length} failed.`);
