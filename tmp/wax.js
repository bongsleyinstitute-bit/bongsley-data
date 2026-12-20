/* Shared WAX helpers for The Bongsley Institute tools.
   Read-only: every request is a public query. No wallet login, keys or signing. */
(function (global) {
  "use strict";

  const HOSTS = {
    rpc: ["wax.eosusa.io", "api.waxsweden.org", "wax.greymass.com", "wax.eosrio.io"],
    aa:  ["wax.api.atomicassets.io", "wax-atomic-api.eosphere.io", "wax-atomic.alcor.exchange", "wax.eosusa.io"],
    // EOS Rio's history index was found to be weeks behind (Dec 2026), so it is not used for history.
    hyp: ["wax.eosusa.io", "api.waxsweden.org", "wax.eosphere.io"],
    // Most history services keep only recent months. This one keeps WAX's complete history (checked Dec 2026).
    hist: ["wax-history.eosdac.io"],
    al:  ["api.alcor.exchange"]
  };
  const RPC_PATHS = new Set(["/v1/chain/get_account", "/v1/chain/get_table_rows", "/v1/chain/get_table_by_scope", "/v1/chain/get_abi"]);

  class AccountNotFound extends Error { constructor() { super("WAX account not found."); this.name = "AccountNotFound"; } }
  class Unsupported extends Error { constructor(m) { super(m || "This contract index is unavailable."); this.name = "Unsupported"; } }
  class Cancelled extends Error { constructor() { super("Cancelled"); this.name = "Cancelled"; } }

  const sleep = (ms, signal) => new Promise((res, rej) => {
    if (signal && signal.aborted) return rej(new Cancelled());
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener("abort", () => { clearTimeout(t); rej(new Cancelled()); }, { once: true });
  });
  const checkCancel = signal => { if (signal && signal.aborted) throw new Cancelled(); };

  /* A reader remembers which provider last worked for each system and paces requests per host. */
  function createReader(signal, onSwitch, start) {
    const nextAt = {}, use = {};
    if (start) for (const k in HOSTS) use[k] = start % HOSTS[k].length; // spread parallel readers across providers
    async function pace(host, ms) {
      const now = Date.now(), t = Math.max(nextAt[host] || 0, now);
      nextAt[host] = t + ms;
      if (t > now) await sleep(t - now, signal);
      checkCancel(signal);
    }
    async function read(system, path, body, opts) {
      opts = opts || {};
      if ((system === "rpc" && !RPC_PATHS.has(path)) || !path.startsWith("/") || (system !== "rpc" && body)) throw new Error("Invalid read operation.");
      const hosts = HOSTS[system], start = use[system] || 0;
      let lastError = "No response";
      for (let i = 0; i < hosts.length; i++) {
        const pick = (start + i) % hosts.length, host = hosts[pick];
        if (i > 0 && onSwitch) onSwitch(host);
        await pace(host, system === "rpc" ? 115 : 255);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), opts.timeout || 15000);
        const relay = () => ctrl.abort();
        if (signal) signal.addEventListener("abort", relay, { once: true });
        try {
          const init = { signal: ctrl.signal, headers: { Accept: "application/json" }, redirect: "error", credentials: "omit" };
          if (body) { init.method = "POST"; init.body = JSON.stringify(body); init.headers["Content-Type"] = "text/plain;charset=UTF-8"; }
          const res = await fetch("https://" + host + path, init);
          const text = await res.text();
          let j = null; try { j = JSON.parse(text); } catch (e) { /* handled below */ }
          if (!res.ok) {
            const err = j && j.error, what = err ? (((err.details || [])[0] || {}).message || "") + " " + (err.what || "") : "";
            if (/unknown key|unknown account/i.test(what)) throw new AccountNotFound();
            if (/index/i.test(what) && /table/i.test(what)) throw new Unsupported();
            throw new Error("HTTP " + res.status + (what.trim() ? " · " + short(what.trim(), 95) : ""));
          }
          if (!j || typeof j !== "object") throw new Error("Unexpected response format.");
          if (j.error || j.success === false) throw new Error("This query is unavailable.");
          if (opts.validate) opts.validate(j);
          use[system] = pick;
          return j;
        } catch (e) {
          if (signal && signal.aborted) throw new Cancelled();
          if (e instanceof AccountNotFound || e instanceof Unsupported) throw e;
          lastError = host + " · " + short(e.name === "AbortError" ? "Timed out" : (e.message === "Failed to fetch" ? "Network or browser block" : e.message), 150);
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", relay);
        }
      }
      throw new Error(lastError);
    }
    return { read };
  }

  /* Formatting and validation shared by both tools */
  function isName(n) { return typeof n === "string" && /^[.1-5a-z]{1,12}$/.test(n) && !n.endsWith("."); }
  function isAccount(s) { return typeof s === "string" && /^(?:[.1-5a-z]{1,12}|[.1-5a-z]{12}[1-5a-j])$/.test(s) && !s.endsWith("."); }
  function nameToKey(name) {
    if (!isName(name)) throw new Error("Invalid WAX account name.");
    const alpha = ".12345abcdefghijklmnopqrstuvwxyz";
    let v = 0n;
    for (let i = 0; i < name.length; i++) v |= BigInt(alpha.indexOf(name[i])) << BigInt(59 - i * 5);
    return v.toString();
  }
  function short(s, len) { s = String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/g, " "); return s.length <= len ? s : s.slice(0, len - 1) + "…"; }
  function num(text) { const v = parseFloat(String(text == null ? "" : text).trim().split(" ")[0]); return isFinite(v) ? v : 0; }
  // Exact decimal formatting for chain amounts (strings like "12.34560000 WAX")
  function fmt(n) {
    if (typeof n === "string") {
      const s = n.trim().split(" ")[0];
      if (/^-?\d+(\.\d+)?$/.test(s)) {
        let [i, f = ""] = s.replace("-", "").split("."); f = f.replace(/0+$/, "");
        i = i.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
        return (s.startsWith("-") ? "-" : "") + i + (f ? "." + f : "");
      }
      n = num(n);
    }
    return Number(n).toLocaleString("en-US", { maximumFractionDigits: 8 });
  }
  function asset(text) { const parts = String(text || "").trim().split(" "); return fmt(parts[0]) + " " + parts[parts.length - 1]; }
  function localDate(value) {
    let t = Number(value);
    let d;
    if (String(value).trim() !== "" && isFinite(t) && t > 0) { if (t < 1e11) t *= 1000; d = new Date(t); }
    else if (value) { const s = String(value); d = new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : s + "Z"); }
    if (!d || isNaN(d)) return "";
    return d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  }
  function csvQuote(s) {
    s = String(s == null ? "" : s).replace(/[\r\n]+/g, " ").trim();
    if (s.length && "=+-@".includes(s[0])) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }
  function download(filename, text, type) {
    const blob = new Blob(["\ufeff" + text], { type: type || "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch (e) {
      const ta = document.createElement("textarea"); ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select(); let ok = false; try { ok = document.execCommand("copy"); } catch (x) {} ta.remove(); return ok;
    }
  }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  // Only allow links to known public sites
  const LINK_HOSTS = ["wax.atomichub.io", "alcor.exchange", "explorer.alcor.exchange", "api.alcor.exchange", "waxdao.io", "nfthive.io", "www.fadedmonsuta.com", "www.hoardio.com", "wax.api.atomicassets.io", "waxblock.io", "neftyblocks.com", "waxdao.waxportal.com"];
  function safeUrl(u) {
    try { const x = new URL(u); return x.protocol === "https:" && LINK_HOSTS.includes(x.hostname) ? x.href : ""; } catch (e) { return ""; }
  }
  function remember(key, value) { try { localStorage.setItem(key, value); } catch (e) {} }
  function recall(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }

  global.WAX = { HOSTS, createReader, AccountNotFound, Unsupported, Cancelled, sleep, checkCancel, isName, isAccount, nameToKey, short, num, fmt, asset, localDate, csvQuote, download, copyText, esc, safeUrl, remember, recall };
})(window);
