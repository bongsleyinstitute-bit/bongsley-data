/* WAX Wallet Scanner engine — web port of WAX Wallet Scanner 1.1 (Core, Wallet, Market, Farms, Creators, History).
   Read-only: finds balances, claims, stakes, offers and resources tied to a public WAX account. */
(function (global) {
  "use strict";
  const W = global.WAX;
  const WB = "https://waxblock.io/", AM = "https://wax.atomichub.io", AL = "https://alcor.exchange/v/wax", EXP = "https://explorer.alcor.exchange/wax/account/", DAO = "https://waxdao.io", HIVE = "https://nfthive.io";
  const CREATOR_CODES = ["atomicdropsx", "atomicpacksx", "nfthivedrops", "nfthivepacks", "nfthivecraft", "neftyblocksd", "neftyblocksp", "blend.nefty"];
  const CREATOR_TITLES = ["AtomicHub drops", "AtomicHub packs", "NFT Hive drops", "NFT Hive packs", "NFT Hive crafts", "NeftyBlocks drops", "NeftyBlocks packs", "NeftyBlocks blends"];
  const SIGNAL = /stake|claim|unstak|stak[ie]|harvest|deposit|withdraw|farm|reward|vesting|vested|vault|lend|borrow|lockup|bond|unstk|redeem|liquidity|refund|payout|pool|resourc|yield|delegate|unstaking|unstake|rental/i;
  const KNOWN = new Set(["eosio", "eosio.token", "atomicassets", "atomicmarket", "stake.faded", "farms.waxdao", "swap.alcor", "tf.waxdao", "waxdaofarmer", "eosio.ram", "eosio.stake", "eosio.powerup", "eosio.rex", "eosio.ramfee", "eosio.null", "eosio.saving", ...CREATOR_CODES]);
  const SECTIONS = [
    { id: "all", label: "All findings" }, { id: "Invalid offers", label: "Invalid offers" }, { id: "Ready", label: "Ready to claim" },
    { id: "Committed", label: "Committed" }, { id: "Staked", label: "Staked & pools" }, { id: "Resources", label: "Resources" },
    { id: "Wallet", label: "Wallet tokens" }, { id: "Review", label: "Review" }, { id: "Coverage", label: "Coverage" }
  ];

  const s = v => v == null ? "" : String(v);
  const obj = v => (v && typeof v === "object" && !Array.isArray(v)) ? v : null;
  const arr = v => Array.isArray(v) ? v : [];
  const yes = v => { const x = s(v); return x === "1" || x.toLowerCase() === "true"; };
  const N = W.num, F = W.fmt;
  // Findings the Claim Center (tools/claim/) can act on.
  const CLAIMABLE = new Set(["Ready|Withdraw", "Ready|Claim NFT", "Ready|Seller claim", "Ready|Reclaim NFT", "Ready|Unclaimed pack", "Committed|Open offer",
    "Committed|Refund pending", "Resources|Estimate", "Staked|NFT farm", "Staked|Legacy farm", "Staked|Wombat", "Ready|Wombat claim", "Review|Pack result"]);
  const idOf = (o, k) => { const v = s(o && o[k]); if (!/^\d{1,21}$/.test(v)) throw new Error("Expected a numeric " + k + "."); return v; };
  const contract = (c, t, sc) => EXP + c + "?view=contract" + (t ? "&table=" + encodeURIComponent(t) : "") + (sc ? "&scope=" + encodeURIComponent(sc) : "");
  const nowSec = () => Math.floor(Date.now() / 1000);

  function accent(f) {
    if (f.priority === "warn") return "#f5b76b";
    return ({ "Invalid offers": "#ff967f", Ready: "#62e9bf", Committed: "#ffd07e", Staked: "#c6adff", Resources: "#8dbbff", Review: "#f3b576", Coverage: "#87b5af" })[f.section] || "#afcadd";
  }
  function csvRow(f) { return [f.section, f.action, f.title, f.amount, f.info, f.url, f.proof].map(W.csvQuote).join(","); }

  async function scan(name, depth, reader, signal, progress, emit) {
    const user = String(name || "").trim().toLowerCase();
    if (!W.isName(user)) throw new Error("Use a public WAX account name, such as .iqy.wam.");
    const items = [], seen = new Set(), collections = new Map(), contacts = new Map();
    const accountPage = EXP + user, profile = AM + "/profile/wax-mainnet/" + user;
    let acc = null, free = 0;
    const cancel = () => W.checkCancel(signal);

    function add(section, action, title, amount, info, url, proof, key, warn) {
      cancel();
      const row = { section, action, title: W.short(title, 185), amount: W.short(amount, 140), info: W.short(info, 1650), url: url || "", proof: proof || "", priority: warn ? "warn" : "" };
      const k = key || [section, action, row.title, row.amount, row.info, row.proof].join(" ");
      if (seen.has(k)) return; seen.add(k);
      row.claim = CLAIMABLE.has(section + "|" + action) || /Invalid offer/.test(action);
      row.accent = accent(row);
      items.push(row); emit(row);
    }
    function warn(label, detail, link) { add("Coverage", "Incomplete", label, "Review", detail + " Missing data does not mean a zero balance.", link || accountPage, "", "", true); }
    async function check(label, work, link) {
      cancel(); progress(label);
      try { await work(); add("Coverage", "Checked", label, "OK", "The query finished. Empty results apply only to this source and the filters used.", link || accountPage); }
      catch (e) { if (e instanceof W.Cancelled || (signal && signal.aborted)) throw new W.Cancelled(); warn(label, e.message, link); }
    }

    /* ---- chain table helpers ---- */
    async function table(code, tbl, scope, key, index, limit, maxPages, all) {
      key = key || ""; index = index || 1; limit = limit || 100; maxPages = maxPages || 50; if (all === undefined) all = true;
      const rows = [], args = { code, table: tbl, scope, json: true, limit };
      if (key) { const a = BigInt(key); args.lower_bound = key; args.upper_bound = (a === 18446744073709551615n ? a : a + 1n).toString(); }
      if (index > 1) { args.index_position = String(index); args.key_type = "i64"; }
      for (let i = 0; ; i++) {
        cancel();
        const block = await reader.read("rpc", "/v1/chain/get_table_rows", Object.assign({}, args), { validate: j => { if (!Array.isArray(j.rows)) throw new Error("Incomplete data."); } });
        rows.push(...block.rows.filter(obj));
        if (!all || !yes(block.more) || (key && index === 1)) break;
        const next = s(block.next_key);
        if (i + 1 >= maxPages || !next || next === s(args.lower_bound) || (index > 1 && key && next !== key)) {
          if (index > 1 && key && next !== key && next !== "") break;
          throw new Error("Page limit or repeated table key. Some rows could not be read.");
        }
        args.lower_bound = next;
      }
      return rows;
    }
    const byName = async (code, tbl, nm, field, scope) => (await table(code, tbl, scope || code, W.nameToKey(nm), 1, 2)).find(o => s(o[field]) === nm) || null;
    const byId = async (code, tbl, scope, id, field) => (await table(code, tbl, scope, id, 1, 2)).find(o => s(o[field]) === id) || null;
    async function* api(endpoint, query, unique) {
      const ids = new Set();
      for (let page = 1; ; page++) {
        const data = await reader.read("aa", "/" + endpoint + "?" + query + "&limit=50&page=" + page, null, { validate: j => { if (!Array.isArray(j.data)) throw new Error("Unexpected AtomicAssets response."); } });
        let n = 0;
        for (const x of data.data) if (s(x[unique]) !== "" &&!ids.has(s(x[unique]))) { ids.add(s(x[unique])); n++; yield x; }
        if (data.data.length < 50) break;
        if (n === 0 || page >= 500) throw new Error("Partial results. The provider repeated a page or reached the scan limit.");
      }
    }
    // Verify the secondary index with a real row before assuming a zero result for a wallet.
    async function indexed(code, tbl, owner) {
      const test = (await table(code, tbl, code, "", 1, 1, 1, false))[0];
      if (!test) return [];
      const sample = s(test[owner]); if (!W.isName(sample)) throw new Error("Unknown owner field.");
      for (let k = 2; k <= 5; k++) {
        let v;
        try { v = await table(code, tbl, code, W.nameToKey(sample), k, 4, 1, false); }
        catch (e) { if (e instanceof W.Unsupported) break; throw e; }
        if (!v.some(x => s(x[owner]) === sample)) continue;
        return (await table(code, tbl, code, W.nameToKey(user), k, 1000, 1)).filter(x => s(x[owner]) === user);
      }
      throw new Error("No verified account index available for " + code + " / " + tbl + ".");
    }

    /* ---- Wallet ---- */
    function account() {
      const liquid = s(acc.core_liquid_balance);
      if (liquid) add("Wallet", "Liquid", "WAX", W.asset(liquid), "Spendable native balance reported by WAX. A token with the same symbol issued by another contract is separate.", accountPage, "eosio.token", "native");
      const self = obj(acc.self_delegated_bandwidth) || {};
      for (const k of ["cpu", "net"]) {
        const field = k + "_weight", label = k.toUpperCase();
        const own = N(self[field]), totalW = N((obj(acc.total_resources) || {})[field]);
        if (own > 0) add("Staked", "Self stake", label + " stake", F(own) + " WAX", "Staked by " + user + " to this account. Unstaking rules apply.", accountPage, "eosio · self_delegated_bandwidth");
        if (totalW > own) add("Resources", "Delegated in", label + " from others", F(+(totalW - own).toFixed(8)) + " WAX", "Other accounts provide this allocation. Excluded from your stake.", accountPage, "eosio · total_resources");
        const lim = obj(acc[k + "_limit"]);
        if (lim) add("Resources", "Available", label + " capacity", N(lim.available) < 0 ? "Unlimited" : F(Math.round(N(lim.available) / (k === "cpu" ? 1000 : 1024) * 1000) / 1000) + (k === "cpu" ? " ms" : " KiB"), "Current execution capacity can fluctuate. Its source can include PowerUp and delegations.", accountPage, "eosio · " + k + "_limit");
      }
      const refund = obj(acc.refund_request);
      if (refund) {
        const n = N(refund.cpu_amount) + N(refund.net_amount);
        if (n > 0) add("Committed", "Refund pending", "Unstaking refund", F(+n.toFixed(8)) + " WAX", "Requested " + W.localDate(refund.request_time) + ". CPU " + s(refund.cpu_amount) + " · NET " + s(refund.net_amount) + ". Check pending release in your resource manager.", accountPage, "eosio · refunds");
      }
      const totalRam = N(acc.ram_quota), used = N(acc.ram_usage); free = Math.max(0, totalRam - used);
      add("Resources", "RAM", "Free account RAM", F(free) + " bytes", F(used) + " bytes used of " + F(totalRam) + " bytes. Contract balances for collections are shown separately.", accountPage, "eosio · account RAM");
      const rex = obj(acc.rex_info);
      if (rex && N(rex.rex_balance) > 0) add("Staked", "REX", "Resource exchange", s(rex.rex_balance), "Check maturity and any pending instructions before redemption.", accountPage, "eosio · rex_info");
    }
    async function delegations() {
      for (const x of await table("eosio", "delband", user)) {
        const who = s(x.to); if (who === user || s(x.from) !== user || !W.isName(who)) continue;
        const t = N(x.cpu_weight) + N(x.net_weight);
        if (t > 0) add("Staked", "Delegated out", "Stake for " + who, F(+t.toFixed(8)) + " WAX", "CPU " + s(x.cpu_weight) + " · NET " + s(x.net_weight) + ". Provided by " + user + ". Unstake from " + user + " to get it back.", contract("eosio", "delband", user), "eosio · delband");
      }
    }
    async function ramMarket() {
      const m = (await table("eosio", "rammarket", "eosio"))[0] || {};
      const b = N((obj(m.base) || {}).balance), q = N((obj(m.quote) || {}).balance);
      if (b <= 0 || q <= 0 || !s((obj(m.quote) || {}).balance).endsWith(" WAX")) throw new Error("RAM reserves unavailable.");
      const est = free * q / (b + free);
      add("Resources", "Estimate", "Free RAM · gross estimate", "≈ " + F(Math.round(est * 1e4) / 1e4) + " WAX", "Estimated value of " + F(free) + " unused account bytes at current reserves before fees. This is the same free RAM shown in bytes. Some RAM may be reserved or non-saleable. No sale was requested.", contract("eosio", "rammarket"), "eosio · rammarket");
    }
    async function tokens() {
      const found = new Set(); let wax = false;
      for (let skip = 0; ;) {
        const j = await reader.read("hyp", "/v2/state/get_tokens?account=" + user + "&limit=1000&skip=" + skip);
        if (s(j.account) !== user || !Array.isArray(j.tokens)) throw new Error("Unexpected token response.");
        const before = found.size;
        for (const x of j.tokens) {
          const issue = s(x.contract), sym = s(x.symbol); if (!W.isName(issue) || !sym) continue;
          if (found.has(issue + "/" + sym)) continue; found.add(issue + "/" + sym);
          if (sym === "WAX" && issue === "eosio.token") { wax = true; if (s(acc.core_liquid_balance)) continue; }
          if (N(x.amount) <= 0) continue;
          add("Wallet", "Liquid", sym + " · " + issue, F(s(x.amount)) + " " + sym, "Indexed token balance. Verify the issuer. Any contract can issue a similarly named token. No price or legitimacy is assumed.", contract(issue, "accounts", user), issue + " · accounts");
        }
        skip += j.tokens.length;
        if (j.tokens.length < 1000) break;
        if (found.size === before || skip > 30000) throw new Error("Token list could not be fully paginated.");
      }
      if (!wax && N(acc.core_liquid_balance) > 0) throw new Error("The token index appears incomplete. Native WAX came from the account record.");
    }
    async function faded() {
      const v = await reader.read("hyp", "/v2/history/get_actions?account=" + user + "&filter=token.faded:transfer&sort=desc&limit=250");
      if (!Array.isArray(v.actions)) throw new Error("THC history not returned.");
      const a = v.actions.find(z => s(z.act && z.act.data && z.act.data.from) === "stake.faded" && s(z.act.data.to) === user);
      if (!a) return;
      const d = a.act.data;
      add("Review", "Past payout", "Faded Monsuta · THC", "Check project", "Received " + s(d.quantity) + " on " + W.localDate(a.timestamp) + " from stake.faded. This is a past payout. The account has no public staking table for pending THC. Check the project for a current balance. Search covers up to 250 recent THC transfers.", "https://www.fadedmonsuta.com/", /^[a-f0-9]{64}$/i.test(s(a.trx_id)) ? "https://waxblock.io/transaction/" + a.trx_id : "", "faded");
    }

    /* ---- Market ---- */
    function money(price) {
      price = obj(price) || {}; const n = parseInt(s(price.token_precision), 10);
      if (!(n >= 0 && n <= 18) || !s(price.amount) || !s(price.token_symbol)) return "See record";
      const raw = s(price.amount).replace(/^0+(?=\d)/, "");
      if (!/^\d+$/.test(raw)) return "See record";
      const padded = raw.padStart(n + 1, "0"), whole = padded.slice(0, padded.length - n), frac = padded.slice(padded.length - n);
      return F(whole + (n ? "." + frac : "")) + " " + price.token_symbol;
    }
    // Find the transaction that created an offer, so "View record" opens a readable page on waxblock.io.
    async function creationTx(action, x) {
      const block = s(x.created_at_block), fallback = WB + "account/" + user;
      if (!/^\d+$/.test(block)) return fallback;
      try {
        const j = await reader.read("hyp", "/v2/history/get_actions?account=" + user + "&filter=atomicmarket:" + action + "&after=" + block + "&before=" + block + "&limit=20");
        const want = money(x.price).replace(/,/g, "");
        const hits = arr(j.actions).filter(a => obj(a) && s(a.act && a.act.data && a.act.data.buyer) === user && String(a.block_num) === block);
        const pick = hits.length === 1 ? hits[0] : hits.find(a => W.asset(s(a.act.data.price)).replace(/,/g, "") === want);
        if (pick && /^[a-f0-9]{64}$/i.test(s(pick.trx_id))) return WB + "transaction/" + pick.trx_id;
      } catch (e) { if (e instanceof W.Cancelled) throw e; }
      return fallback;
    }
    function platform(x) { if (x === "hoardiostore") return "Hoardio"; if (["atomicmarket", "market.wax", "atomichub"].includes(x)) return "AtomicHub"; if (x === "nft.hive") return "NFT Hive"; return x || "AtomicMarket"; }
    async function marketBalance() {
      const data = await byName("atomicmarket", "balances", user, "owner");
      if (!data) return;
      if (!Array.isArray(data.quantities)) throw new Error("Unknown marketplace balance format.");
      for (const v of data.quantities.filter(x => typeof x === "string" && N(x) > 0))
        add("Ready", "Withdraw", "AtomicMarket balance", W.asset(v), "Current internal balance shared by AtomicMarket interfaces, including compatible Hoardio, AtomicHub and NFT Hive trades. Outbid bids and canceled offers can credit this balance. Historical refunds are not added a second time.", profile, contract("atomicmarket", "balances"));
    }
    async function offers(template) {
      const kind = template ? "template_buyoffers" : "buyoffers", states = template ? "0" : "0,4";
      for await (const x of api("atomicmarket/v1/" + kind, "buyer=" + user + "&state=" + states, "buyoffer_id")) {
        if (s(x.buyer) !== user || s(x.market_contract) !== "atomicmarket") continue;
        const state = s(x.state);
        if (state !== "0" && (template || state !== "4")) continue;
        const id = idOf(x, "buyoffer_id"), tid = s((obj(x.template) || {}).template_id), title = template ? "Template #" + tid : "Asset offer #" + id;
        const via = platform(s(x.maker_marketplace)), col = s((obj(x.collection) || {}).collection_name);
        // Pages where the buyer can review and cancel: the template page lists its open offers; asset offers have their own page.
        const url = via === "Hoardio" ? "https://www.hoardio.com/inventory"
          : template ? (W.isName(col) && /^\d+$/.test(tid) ? AM + "/explorer/template/wax-mainnet/" + col + "/" + tid : profile)
          : AM + "/trading/buy-offer/wax-mainnet/" + id;
        const proof = await creationTx(template ? "createtbuyo" : "createbuyo", x);
        const desc = title + (col ? " · " + col : "");
        let amount = money(x.price);
        const seller = s(x.seller) || s(x.recipient);
        const moved = arr(x.assets).filter(obj).find(a => W.isName(seller) && ((W.isName(s(a.owner)) && s(a.owner) !== seller) || a.burned_at_block != null));
        if (!template && (state === "4" || moved)) {
          let reason = "AtomicMarket marked this offer invalid.";
          if (moved) { const nft = "NFT #" + s(moved.asset_id); reason = moved.burned_at_block != null ? nft + " was burned." : seller + " no longer holds " + nft + ". The index shows " + s(moved.owner) + " as owner."; }
          let status = "Invalid offer", instructions = "Funds still reserved. To recover them, cancel this offer on the marketplace and check your AtomicMarket balance.";
          try {
            const live = await byId("atomicmarket", "buyoffers", "atomicmarket", id, "buyoffer_id");
            if (!live) { add("Coverage", "Offer recheck", "Asset offer #" + id, "No live offer", "The index still lists this offer, but the contract has no matching open record. Excluded from reserved amounts. Check the latest settlement.", url, proof, "closed/" + id); continue; }
            if (s(live.buyer) !== user || live.price == null || N(live.price) <= 0) throw new Error("Could not confirm buyer and price.");
            if (seller && s(live.recipient) && s(live.recipient) !== seller) throw new Error("Recipient differs between contract and index.");
            amount = W.asset(s(live.price));
          } catch (e) {
            if (e instanceof W.Cancelled) throw e;
            warn("Asset offer #" + id, e.message, url);
            status = "Verify invalid offer";
            instructions = "Offer status unconfirmed. The amount is the indexed offer price. Check whether it is still reserved before canceling.";
          }
          add("Invalid offers", status, desc, amount, reason + " " + instructions + " Offer #" + id + " via " + via + ".", url, proof, kind + id);
          continue;
        }
        add("Committed", "Open offer", desc, amount, "Offer #" + id + " placed via " + via + " on " + W.localDate(x.created_at_time) + ". Funds are reserved. Review or cancel on a marketplace before withdrawing. Token issuer " + s((obj(x.price) || {}).token_contract) + ".", url, proof, kind + id);
      }
    }
    async function auctions(selling) {
      const query = (selling ? "seller=" : "buyer=") + user + "&state=" + (selling ? "1,3,4" : "1,3");
      for await (const x of api("atomicmarket/v1/auctions", query, "auction_id")) {
        if (s(x[selling ? "seller" : "buyer"]) !== user || s(x.market_contract) !== "atomicmarket") continue;
        const id = idOf(x, "auction_id"), state = s(x.state);
        const url = AM + "/market/auction/wax-mainnet/" + id, proof = WB + "account/" + user;
        const asset = arr(x.assets).filter(obj)[0] || {};
        const item = W.short(s(asset.name), 64), nm = (item ? item + " · " : "") + "#" + id;
        const price = money(x.price), when = W.localDate(x.end_time);
        if (state === "1" && !selling) { add("Committed", "High bid", "Auction " + nm, price, "Current leading bid at the time of the scan. Listed end " + when + ".", url, proof, "bid" + id); continue; }
        if (state !== "3" && !(selling && state === "4")) continue;
        const field = selling ? "claimed_by_seller" : "claimed_by_buyer"; if (x[field] == null || yes(x[field])) continue;
        const key = "auction-" + field + id;
        if (arr(x.assets).length !== 1) { add("Review", "Legacy auction", nm, "Check status", "This older auction has multiple or missing assets and may follow different settlement rules.", url, proof, key); continue; }
        const reclaim = state === "4"; let confirmed = false, skip = false;
        try {
          const live = await byId("atomicmarket", "auctions", "atomicmarket", id, "auction_id");
          if (live && live[field] != null) {
            if (yes(live[field])) skip = true;
            else confirmed = s(live[selling ? "seller" : "current_bidder"]) === user && yes(live.assets_transferred) && N(live.end_time) > 0 && N(live.end_time) < nowSec() && (!reclaim || s(live.current_bidder) === "");
          }
        } catch (e) { if (e instanceof W.Cancelled) throw e; warn("Auction ownership · #" + id, e.message, url); }
        if (skip) continue;
        const custody = s(asset.owner) === "atomicmarket";
        const ok = selling && !reclaim ? confirmed : (confirmed || custody);
        const why = selling ? (reclaim ? "The sale ended without a bid. Review return of the NFT." : "Seller proceeds may be available. The bid shown is gross, before marketplace fees and royalties.") : "You won this auction. The potential claim is the NFT, not a WAX refund. Winning bid " + price + ".";
        add(ok ? "Ready" : "Review", !ok ? "Check auction" : selling ? (reclaim ? "Reclaim NFT" : "Seller claim") : "Claim NFT", nm, selling && !reclaim ? price + " gross" : "1 NFT",
          why + " Ended " + when + ". " + (confirmed ? "Verified against the current auction row." : custody ? "Marketplace index shows unclaimed status and current NFT custody." : "The index shows an incomplete claim. Verify on the marketplace.") + " Asset #" + s(asset.asset_id) + ".", url, proof, key);
      }
    }

    /* ---- Farms & pools ---- */
    const lock = (row, field) => N(row[field]) <= 0 ? "" : " Recorded unlock " + W.localDate(row[field]) + ".";
    function reward(title, quantity, issuer, link, proof, vested) {
      if (N(quantity) <= 0) return;
      add(vested ? "Review" : "Ready", vested ? "Vesting" : "Reward", title, W.asset(quantity), "Stored reward from " + issuer + ". Further rewards may have accrued since the last account update. Verify vesting and farm funding at the project before claiming.", link, proof);
    }
    async function tokenFarms() {
      for (const x of await table("tf.waxdao", "stakers", user)) {
        const farm = s(x.farm_name); if (!W.isName(farm)) continue;
        const url = contract("tf.waxdao", "stakers", user);
        if (N(x.balance) > 0) add("Staked", "Token farm", "WaxDAO · " + farm, W.asset(s(x.balance)), "Tokens staked in " + farm + "." + lock(x, "vesting_end_time"), DAO, url);
        for (const t of arr(x.claimable_balances).filter(obj)) reward("WaxDAO · " + farm, s(t.quantity), s(t.contract), DAO, url, N(x.vesting_end_time) > nowSec());
      }
    }
    async function nftFarms() {
      const owner = await byName("farms.waxdao", "users", user, "wallet");
      if (owner && N(owner.wax_balance) > 0) add("Review", "Deposit", "WaxDAO · internal WAX", W.asset(s(owner.wax_balance)), "The farm service holds this recorded amount. Check withdrawal eligibility on WaxDAO.", DAO, contract("farms.waxdao", "users"));
      for (const x of await indexed("farms.waxdao", "stakers", "user")) {
        const farm = s(x.farmname); if (!W.isName(farm)) continue;
        const page = DAO + "/v2/farm/" + farm, proof = contract("farms.waxdao", "stakers");
        const n = arr(x.asset_ids).length;
        if (n > 0) add("Staked", "NFT farm", "WaxDAO · " + farm, n + " NFT" + (n === 1 ? "" : "s"), "NFTs recorded in the farm. Check rewards separately. Recorded hourly rates " + arr(x.rates_per_hour).filter(obj).map(r => s(r.quantity)).join(", ") + ".", page, proof);
        for (const t of arr(x.claimable_balances).filter(obj)) reward("WaxDAO · " + farm, s(t.quantity), s(t.contract), page, proof);
      }
    }
    async function legacyTokens() {
      for (const x of await indexed("waxdaofarmer", "tokens", "user")) {
        const nm = "WaxDAO · " + s(x.poolname), proof = contract("waxdaofarmer", "tokens");
        if (N(x.amountstaked) > 0) add("Staked", "Legacy pool", nm, W.asset(s(x.amountstaked)), "Staking token from " + s(x.contract) + "." + lock(x, "unlocktime"), DAO, proof);
        if (N(x.balance) > 0) add("Review", "Pool balance", nm, W.asset(s(x.balance)), "Legacy balance in the pool row. Verify its use and withdrawal conditions.", DAO, proof);
        reward(nm, s(x.claimable), s(x.rwdcontract), DAO, proof);
      }
    }
    async function legacyNft() {
      const rows = await table("waxdaofarmer", "stakerzz", user);
      rows.push(...await indexed("waxdaofarmer", "stakerzz", "username"));
      const farms = new Set();
      for (const x of rows.filter(r => s(r.username) === user)) {
        const farm = s(x.farmname), nm = "WaxDAO · " + farm, proof = contract("waxdaofarmer", "stakerzz", user);
        const n = Math.max(arr(x.assets).length, Math.floor(N(x.totalstaked)));
        if (n > 0) { farms.add(farm); add("Staked", "Legacy farm", nm, n + " NFTs", "Legacy NFT staking record." + lock(x, "unlocktime"), DAO, proof); }
        if (N(x.rambalance) > 0) add("Resources", "Farm RAM", nm, W.asset(s(x.rambalance)), "Recorded RAM credit on this farm.", DAO, proof);
        reward(nm, s(x.claimable), s(x.contract), DAO, proof);
      }
      const groups = new Map();
      for (const x of await indexed("waxdaofarmer", "noncustodial", "wallet")) groups.set(s(x.farmname), (groups.get(s(x.farmname)) || 0) + 1);
      for (const [farm, count] of groups) if (!farms.has(farm)) add("Staked", "NFT registration", "WaxDAO · " + farm, count + " NFTs", "Noncustodial registrations. These NFTs may also appear in wallet inventory. Confirm active status before relying on the count.", DAO, contract("waxdaofarmer", "noncustodial"));
    }
    async function alcor() {
      const data = await reader.read("al", "/wax/accounts/" + user + "/positions");
      if (s(data.account) !== user || s(data.chain) !== "wax" || !Array.isArray(data.positions)) throw new Error("Invalid Alcor response.");
      const pos = data.positions.filter(p => obj(p) && s(p.owner) === user && !s(p.closed_at));
      if (N((obj(data.summary) || {}).positions) > pos.length) warn("Alcor positions", "More positions reported than returned by Alcor.", AL + "/swap/positions");
      for (const p of pos) {
        const id = idOf(p, "position_id"), url = AL + "/swap/positions", proof = WB + "account/" + user;
        const st = obj(p.state) || {}, a = obj(st.tokenA), b = obj(st.tokenB);
        if (!a || !b) { add("Review", "Pool position", "Alcor #" + id, "Check pool", "Position details missing in the price index.", url, proof); continue; }
        const nm = "Alcor · " + s(a.symbol) + "/" + s(b.symbol) + " #" + id;
        const amounts = F(N(a.amount)) + " " + s(a.symbol) + " + " + F(N(b.amount)) + " " + s(b.symbol);
        const detail = "Liquidity in pool #" + s(p.pool_id) + " held through " + s(a.contract) + " and " + s(b.contract) + ". " + (yes(st.inRange) ? "In range." : "Outside the quoted range.") + (s(p.locked_until) ? " Lock record " + W.localDate(p.locked_until) + "." : "");
        if (N(p.liquidity) > 0) add("Staked", "Liquidity", nm, amounts, detail, url, proof);
        for (const coin of [a, b]) if (N(coin.fees) > 0) add("Ready", "Pool fees", nm, F(N(coin.fees)) + " " + s(coin.symbol), "Uncollected fee estimate for position #" + id + " on " + s(coin.contract) + ". Check the current amount at Alcor.", url, proof);
        await check("Alcor · incentives #" + id, async () => {
          const stakes = await byId("swap.alcor", "stakingpos", "swap.alcor", id, "posId");
          for (const raw of arr(stakes && stakes.incentiveIds)) {
            const inc = s(raw);
            const details = await byId("swap.alcor", "incentives", "swap.alcor", inc, "id");
            const stake = await byId("swap.alcor", "stakes", inc, id, "posId");
            const rw = obj(details && details.reward) || {}, q = s(rw.quantity);
            let desc = "Pool position #" + id + " is linked to farm #" + inc + ". Its liquidity is counted once. Check the farm page for live accrual.";
            const units = q.split(" "); let pending = N(stake && stake.rewards);
            if (units.length === 2 && pending > 0) {
              const decimals = units[0].includes(".") ? units[0].split(".")[1].length : 0;
              pending = pending / Math.pow(10, decimals);
              desc += " Stored reward " + F(pending) + " " + units[1] + " from " + s(rw.contract) + ".";
            }
            add("Review", "Farm rewards", "Alcor farm #" + inc + " · position #" + id, "Check farm", desc, AL + "/swap/farms", contract("swap.alcor", "stakingpos"));
          }
        }, AL + "/swap/farms");
      }
    }

    /* ---- Creators, deposits, packs ---- */
    async function collectionsOf(author) {
      for await (const c of api("atomicassets/v1/collections", (author ? "author=" : "authorized_account=") + user, "collection_name")) {
        const n = s(c.collection_name), own = s(c.author) === user;
        if (!W.isName(n)) continue;
        if (!own && !arr(c.authorized_accounts).some(x => s(x) === user)) throw new Error("The endpoint ignored the collection filter.");
        collections.set(n, own);
      }
    }
    function amounts(o, field, code, tbl, label, owner) {
      if (!o) return;
      if (!Array.isArray(o[field])) throw new Error("Missing token balance list.");
      for (const v of o[field]) {
        const quantity = obj(v) ? s(v.quantity) : s(v);
        if (N(quantity) <= 0) continue;
        const issuer = obj(v) ? s(v.contract) : "";
        const descr = !owner ? "An internal balance for this wallet. Check the project for withdrawal rules. It may be reserved for use in the app." : "This deposit belongs to the collection. A creator role alone may not allow withdrawal.";
        add(!owner ? "Review" : "Resources", !owner ? "Deposit" : "Collection funds", label + (owner ? " · " + owner : ""), W.asset(quantity), descr + (issuer ? " Issuer " + issuer + "." : ""), contract(code, tbl), code + " · " + tbl);
      }
    }
    async function deposits() {
      for (const row of ["atomicassets|balances|owner|quantities|AtomicAssets", "atomicdropsx|balances|identifier|quantities|AtomicHub drops", "nfthivedrops|balances|user|quantities|NFT Hive drops", "nfthivecraft|balances|account|assets|NFT Hive crafts", "neftyblocksd|balances|owner|quantities|NeftyBlocks drops", "blend.nefty|extbalances|owner|quantities|NeftyBlocks blends"]) {
        const f = row.split("|");
        await check(f[4] + " · wallet deposit", async () => amounts(await byName(f[0], f[1], user, f[2]), f[3], f[0], f[1], f[4]), contract(f[0], f[1]));
      }
      await check("Alcor · account deposits", async () => {
        for (const o of await table("swap.alcor", "balances", user)) {
          const x = obj(o.assetBalance) || {};
          if (N(x.quantity) > 0) add("Review", "Deposit", "Alcor · " + s(x.contract), W.asset(s(x.quantity)), "Internal swap balance recorded for this account. Check availability on Alcor.", AL + "/portfolio", contract("swap.alcor", "balances", user));
        }
      }, AL + "/portfolio");
    }
    async function creatorFunds() {
      for (const [c, isAuthor] of collections) {
        const role = isAuthor ? "Author" : "Authorized", view = AM + "/explorer/collection/wax-mainnet/" + c;
        add("Coverage", role, c, "8 RAM checks", "Scanning creator accounts for " + c + ". Creator funds are listed separately from personal funds. Check each RAM result below for any provider failures.", view);
        for (let i = 0; i < CREATOR_CODES.length; i++) {
          const code = CREATOR_CODES[i], label = CREATOR_TITLES[i];
          await check(c + " · " + label, async () => {
            const b = await byName(code, "rambalances", c, "collection_name");
            if (b && b.byte_balance == null) throw new Error("Unknown RAM balance format.");
            const dest = code === "nfthivedrops" ? HIVE + "/creator/" + c + "/dropcreator" : view;
            if (b && N(b.byte_balance) !== 0) add("Resources", "Collection RAM", c + " · " + label, F(N(b.byte_balance)) + " bytes", role + " on " + c + ". This is a collection-level RAM credit held by " + code + ". It is separate from wallet RAM. Availability and withdrawal rights depend on the platform.", dest, contract(code, "rambalances"));
            if (code === "atomicdropsx" || code === "neftyblocksd") amounts(await byName(code, "colbalances", c, "identifier"), "quantities", code, "colbalances", label, c);
            if (code === "neftyblocksp") amounts(await byName(code, "balances", c, "collection_name"), "quantities", code, "balances", label, c);
            if (code === "nfthivedrops") { const fee = await byName(code, "pfpfees", c, "collection_name"); if (fee && N(fee.quantity) > 0) add("Resources", "Fee credit", c + " · NFT Hive", W.asset(s(fee.quantity)), "Creator credit for PFP drops. Check management permissions.", dest, contract(code, "pfpfees")); }
          }, contract(code, "rambalances"));
        }
      }
    }
    async function packClaims() {
      // nfthivepacks has no owner index, but the table is small: read it all and filter.
      for (const p of (await table("nfthivepacks", "unpackpacks", "nfthivepacks", "", 1, 1000, 20)).filter(r => s(r.owner) === user)) {
        const pack = idOf(p, "pack_asset_id");
        const due = await byId("nfthivepacks", "unpackresult", "nfthivepacks", pack, "pack_asset_id");
        if (due) add("Ready", "Unclaimed pack", "NFT Hive · pack #" + pack, "1 pack", "Opened at NFT Hive but never claimed. Claiming sends the pack's cards to your wallet.", HIVE, contract("nfthivepacks", "unpackpacks"));
        else add("Review", "Unpacking", "NFT Hive · pack #" + pack, "1 pack", "Opened at NFT Hive. The result may still be processing. Check again later.", HIVE, contract("nfthivepacks", "unpackpacks"));
      }
    }
    async function atomicPacks() {
      for (const p of (await table("atomicpacksx", "unboxpacks", "atomicpacksx", W.nameToKey(user), 2, 1000, 20)).filter(r => s(r.unboxer) === user)) {
        const pack = idOf(p, "pack_asset_id");
        add("Ready", "Unclaimed pack", "AtomicHub · pack #" + pack, "1 pack", "Opened at AtomicHub but never claimed. Claiming sends the pack's cards to your wallet.", AM, contract("atomicpacksx", "unboxpacks"));
      }
    }
    async function neftyPacks() {
      for (const p of (await table("neftyblocksp", "claimassets", "neftyblocksp", W.nameToKey(user), 2, 1000, 20)).filter(r => s(r.recipient) === user)) {
        const open = arr(p.claims).filter(c => obj(c) && !N(c.is_claimed)).length;
        if (open) add("Ready", "Unclaimed pack", "NeftyBlocks · " + s(p.collection_name) + " pack", open + " item" + (open === 1 ? "" : "s"), "Opened at NeftyBlocks but never claimed. Claiming sends the items to your wallet.", "https://neftyblocks.com", contract("neftyblocksp", "claimassets"));
      }
    }
    async function wombat() {
      const rows = await table("wombatmaster", "staked", user, "", 1, 1000, 20);
      const staked = rows.filter(r => !N(r.unstaked_at)).length, cooling = rows.filter(r => N(r.unstaked_at) > 0);
      if (staked) add("Staked", "Wombat", "Wombat · staked NFTs", staked + " NFT" + (staked === 1 ? "" : "s"), "NFTs staked with Wombat, which no longer runs. Unstake them, wait about 2 days, then claim them.", "", contract("wombatmaster", "staked", user));
      if (cooling.length) add("Ready", "Wombat claim", "Wombat · unstaked NFTs", cooling.length + " NFT" + (cooling.length === 1 ? "" : "s"), "Unstaked from Wombat but not claimed yet. Claim them about 2 days after unstaking.", "", contract("wombatmaster", "staked", user));
    }

    /* ---- History discovery ---- */
    function track(nm, tag, score, a) {
      if (!W.isName(nm) || nm === user || KNOWN.has(nm)) return;
      let c = contacts.get(nm);
      if (!c) { c = { name: nm, rank: -1, count: 0, tags: new Set(), tx: "", when: "" }; contacts.set(nm, c); }
      if (score > c.rank) { c.rank = score; c.tx = s(a.trx_id); c.when = W.localDate(a.timestamp); }
      c.count++; if (c.tags.size < 8) c.tags.add(W.short(tag, 45));
    }
    function activity(a) {
      const act = obj(a.act) || {}, d = obj(act.data) || {}, n = s(act.name), code = s(act.account);
      const signed = arr(act.authorization).some(x => s(x && x.actor) === user);
      if (n === "transfer" || n === "logtransfer") {
        if (n === "logtransfer") return;
        const tag = code === "atomicassets" ? "NFT" : W.short(s(d.quantity).split(" ").pop(), 12);
        if (s(d.from) === user) { const hint = SIGNAL.test(s(d.memo)); track(s(d.to), (hint ? "Deposit or staking memo" : "Sent ") + (!hint ? tag : ""), hint ? 4 : 1, a); }
        else if (s(d.to) === user && SIGNAL.test(s(d.memo))) track(s(d.from), "Possible past payout", 2, a);
      } else if (signed) track(code, n, SIGNAL.test(n) ? 5 : 3, a);
    }
    async function discover(depth) {
      let skip = 0, until = "", done = false; const seenActs = new Set();
      while (!done) {
        cancel();
        progress("Reading activity · " + F(seenActs.size) + " actions");
        const page = await reader.read("hyp", "/v2/history/get_actions?account=" + user + "&limit=500&sort=desc&skip=" + skip + (until ? "&before=" + until : ""));
        if (!Array.isArray(page.actions)) throw new Error("Expected account actions.");
        const rows = page.actions.filter(obj);
        if (rows.length === 0) break;
        const prior = seenActs.size;
        for (const a of rows) { const k = s(a.global_sequence) || s(a.trx_id) + "/" + s(a.action_ordinal); if (!seenActs.has(k)) { seenActs.add(k); activity(a); } }
        const count = obj(page.total) || {};
        skip += rows.length;
        done = (s(count.relation) === "eq" && skip >= N(count.value)) || (depth === 1 && seenActs.size >= 1500);
        if (!done && skip >= 7500) {
          const lastBlock = (BigInt(idOf(rows[rows.length - 1], "block_num")) + 1n).toString();
          if (lastBlock === until) { warn("Activity cutoff", "Too many actions in one block."); break; }
          until = lastBlock; skip = 0;
        } else if (prior === seenActs.size && !done) { warn("Activity cutoff", "Repeated history page."); break; }
      }
      add("Coverage", "History", depth === 1 ? "Recent activity" : "Indexed activity", F(seenActs.size) + " actions", "Read from the available Hyperion index. " + (depth === 1 ? "Recent mode checks up to 1,500 actions. Choose Deep scan to read earlier history. " : "Indexers can omit older activity. ") + "Incoming transfers by themselves do not prove a claim. No historical amount is added to a balance.", accountPage);
      const list = [...contacts.values()].sort((a, b) => b.rank - a.rank || b.count - a.count);
      let probed = 0, failed = 0, omitted = 0;
      const strong = list.filter(x => x.rank >= 4).length;
      for (const c of list) {
        cancel();
        if (depth === 1 && c.rank < 4) continue;
        const doScan = depth === 2 || probed < 6;
        let isContract = false, reason = "";
        if (doScan) {
          probed++; progress("Inspecting " + c.name + " · " + probed + " of " + (depth === 1 ? Math.min(6, strong) : list.length));
          try {
            const reg = await reader.read("rpc", "/v1/chain/get_abi", { account_name: c.name });
            const abi = obj(reg.abi); isContract = !!abi;
            if (isContract && depth === 2) reason = await probe(c.name, abi);
          } catch (e) { if (e instanceof W.Cancelled) throw e; failed++; reason = "Some contract data was unavailable."; }
        } else omitted++;
        if (!isContract && c.rank < 3 && !reason) continue;
        const desc = "Evidence from prior activity only. " + [...c.tags].join(" · ") + ". " + (c.when ? "Example " + c.when + ". " : "") + reason + " This does not confirm an active stake, claim or debt.";
        add("Review", isContract ? "Contract history" : "Past activity", c.name, F(c.count) + (c.count === 1 ? " action" : " actions"), desc, isContract ? contract(c.name) : EXP + c.name, /^[a-f0-9]{64}$/i.test(c.tx) ? "https://waxblock.io/transaction/" + c.tx : "", "seen/" + c.name);
      }
      if (failed > 0) warn("Contract discovery", failed + " contract lookups could not be completed.");
      if (omitted > 0) add("Coverage", "Recent scan", "Older or additional projects", omitted + " leads", "Deep scan inspects the remaining candidates and searches likely wallet balance tables.", accountPage);
    }
    // Unknown tables are review leads only. Never treat arbitrary contracts as claimable.
    async function probe(nm, abi) {
      let checkedTables = 0, failed = 0, hits = 0;
      const tables = arr(abi.tables).filter(x => obj(x) && /stake|staker|reward|depos|credit|balanc|wallet|claim|vault|vest|refund|user|farmer|unpaid|lockup/.test(s(x.name))).slice(0, 7);
      for (const t of tables) {
        const tbl = s(t.name); if (!W.isName(tbl)) continue;
        const struct = arr(abi.structs).find(x => obj(x) && s(x.name) === s(t.type));
        const fields = arr(struct && struct.fields).filter(obj);
        const owner = fields.map(x => s(x.name)).find(x => ["account", "owner", "wallet", "user", "username", "staker", "beneficiary", "recipient", "account_name", "user_name", "depositor"].includes(x)) || null;
        checkedTables++;
        try {
          const scoped = (await table(nm, tbl, user, "", 1, 50, 1, false)).filter(o => owner == null || s(o[owner]) === user);
          const match = scoped.slice();
          if (owner && fields[0] && s(fields[0].name) === owner && s(fields[0].type) === "name") { const g = await byName(nm, tbl, user, owner); if (g) match.push(g); }
          if (match.length === 0) continue;
          const vals = [...new Set(match.flatMap(o => Object.entries(o).filter(([k, v]) => /amount|balance|reward|claimable|stake|quantity|credit|deposit/.test(k) && typeof v === "string" && /^[0-9]+(\.[0-9]+)? [A-Z]{1,7}$/.test(v) && N(v) > 0).map(([k, v]) => k + " " + v)))].slice(0, 5);
          hits++;
          add("Review", "Unverified row", nm + " · " + tbl, vals.length ? "Inspect amounts" : "Inspect record", "Wallet-specific contract data. " + vals.join(" · ") + ". The meaning of these fields and any withdrawal rights have not been verified. Excluded from ready items.", contract(nm, tbl, scoped.length ? user : nm), nm + " · " + tbl);
        } catch (e) { if (e instanceof W.Cancelled) throw e; failed++; }
      }
      if (failed > 0) warn(nm + " · discovery", failed + " of " + checkedTables + " candidate tables could not be read.", contract(nm));
      return checkedTables === 0 ? "No standard balance table identified." : "Inspected " + checkedTables + " likely tables, up to 50 wallet rows each. " + hits + " had relevant rows.";
    }

    /* ---- Run ---- */
    progress("Checking " + user + " on WAX mainnet");
    try { acc = await reader.read("rpc", "/v1/chain/get_account", { account_name: user }); }
    catch (e) {
      if (e instanceof W.AccountNotFound || e instanceof W.Cancelled) throw e;
      acc = obj((await reader.read("hyp", "/v2/state/get_account?account=" + user)).account);
    }
    if (!acc || s(acc.account_name) !== user) throw new Error("The provider did not confirm this WAX account.");
    await check("Account, stake and resources", account);
    const groups = [
      async () => {
        await check("AtomicMarket balance", marketBalance, contract("atomicmarket", "balances"));
        await check("Completed and leading bids", () => auctions(false), profile);
        await check("Seller auctions", () => auctions(true), profile);
        await check("Asset buy offers · open and invalid", () => offers(false), profile);
        await check("Template buy offers", () => offers(true), profile);
        await check("Token balances", tokens, accountPage);
        await check("RAM market estimate", ramMarket);
        await check("Stake delegated to others", delegations);
        await check("Faded Monsuta · THC payouts", faded, "https://www.fadedmonsuta.com/");
      },
      async () => {
        await check("Alcor liquidity and farms", alcor, AL + "/swap/positions");
        await check("WaxDAO · token farms", tokenFarms, DAO);
        await check("WaxDAO · NFT farms", nftFarms, DAO);
        await check("WaxDAO · legacy token farms", legacyTokens, DAO);
        await check("WaxDAO · legacy NFT farms", legacyNft, DAO);
        await check("AtomicAssets and creator deposits", deposits);
        await check("NFT Hive · unclaimed packs", packClaims, HIVE);
        await check("AtomicHub · unclaimed packs", atomicPacks, AM);
        await check("NeftyBlocks · unclaimed packs", neftyPacks, "https://neftyblocks.com");
        await check("Wombat · staked NFTs", wombat);
        await check("Wallet-owned collections", () => collectionsOf(true), profile);
        await check("Authorized collections", () => collectionsOf(false), profile);
        await creatorFunds();
      },
      async () => { if (depth > 0) await check(depth === 1 ? "Recent contract history" : "Deep contract history", () => discover(depth), accountPage); }
    ];
    const results = await Promise.allSettled(groups.map(g => g()));
    cancel();
    const failure = results.find(r => r.status === "rejected");
    if (failure) throw failure.reason;
    return items;
  }

  global.Scanner = { scan, SECTIONS, csvRow, accent };
})(window);
