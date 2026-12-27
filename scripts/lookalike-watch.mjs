// Daily look-alike watch: checks whether domains resembling bongsleyinstitute.com are registered.
// New ones are added to data/lookalikes.json and the run fails, so GitHub emails you.
import { readFile, writeFile } from "node:fs/promises";
const NAME = "bongsleyinstitute", REAL = new Set(["bongsleyinstitute.com"]);
const TLDS = ["com", "net", "org", "io", "co", "xyz", "app", "site", "online", "info", "dev", "shop", "store", "live", "pro", "top", "club", "vip", "link", "click", "us", "cc"];
const names = new Set([NAME, "bongsley-institute", "bongsleyinst", "bongsley", "thebongsleyinstitute", "bongsleyinstitutes", "bongsleyinstitue", "bongsleyinstitut", "bongsleyinstltute", "bongsleylnstitute", "b0ngsleyinstitute", "bongs1eyinstitute", "bongsleyinst1tute", "bongsieyinstitute", "bongslyinstitute", "bongsleinstitute", "bongslayinstitute", "bonsleyinstitute", "bongsleyinstitute-claim", "claim-bongsleyinstitute", "bongsleyinstitute-wax", "bongsley-claim", "bongsleyclaim", "bongsleywax"]);
for (let i = 0; i < NAME.length; i++) { names.add(NAME.slice(0, i) + NAME.slice(i + 1)); if (i < NAME.length - 1) names.add(NAME.slice(0, i) + NAME[i + 1] + NAME[i] + NAME.slice(i + 2)); }
const domains = [...names].flatMap(n => TLDS.map(t => n + "." + t)).filter(d => !REAL.has(d));
async function exists(d) {
  for (let tries = 0; tries < 3; tries++) {
    try {
      const r = await fetch("https://dns.google/resolve?name=" + d + "&type=NS");
      const j = await r.json();
      if (j.Status === 3) return false;            // NXDOMAIN: not registered
      if (j.Status === 0) return true;             // registered (has DNS)
    } catch (e) {}
    await new Promise(r => setTimeout(r, 1000));
  }
  return null;
}
let known = []; try { known = JSON.parse(await readFile("data/lookalikes.json", "utf8")).registered || []; } catch (e) {}
const found = [];
for (let i = 0; i < domains.length; i += 20) {
  const batch = domains.slice(i, i + 20);
  const res = await Promise.all(batch.map(exists));
  batch.forEach((d, k) => { if (res[k]) found.push(d); });
}
const fresh = found.filter(d => !known.includes(d));
await writeFile("data/lookalikes.json", JSON.stringify({ checked: domains.length, asOf: new Date().toISOString(), registered: [...new Set(known.concat(found))].sort() }, null, 1) + "\n");
console.log(`Checked ${domains.length} look-alike domains. Registered: ${found.length}.`);
if (fresh.length) { console.error("NEW LOOK-ALIKE DOMAINS REGISTERED:\n- " + fresh.join("\n- ") + "\nCheck what they show (carefully, without connecting a wallet) and warn the community if one copies the site."); process.exit(1); }
