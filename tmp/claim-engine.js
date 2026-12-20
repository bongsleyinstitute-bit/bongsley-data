/* Claim Center — finds things a wallet can claim, unstake, withdraw or sell, and prepares (but never signs)
   the matching blockchain actions. Read-only: every lookup is public data. Signing happens only in the
   visitor's own wallet, after they approve it there. */
(function (global) {
  "use strict";
  const W = global.WAX;
  const s = v => v == null ? "" : String(v);
  const DAY = 864e5;

  /* Every action the Claim Center is allowed to send, and which field must be the connected wallet.
     Anything not on this list is refused before it reaches the wallet. None of these send tokens or
     NFTs to anyone else: each returns things to the wallet that signs it. */
  const ALLOWED = {
    "nfthivepacks:claimunpack": null,            // pack results go to the pack's opener
    "atomicpacksx:claimunboxed": null,
    "neftyblocksp:claim": null,
    "wombatmaster:unstake": "owner",
    "wombatmaster:claim": "owner",
    "waxdaofarmer:unstakeall": "user",
    "farms.waxdao:unstake": "user",
    "farms.waxdao:claim": "user",
    "atomicmarket:withdraw": "owner",
    "atomicmarket:cancelbuyo": null,              // refund goes to the offer's buyer
    "atomicmarket:canceltbuyo": null,
    "atomicmarket:auctclaimbuy": null,            // NFT goes to the auction's winner
    "atomicmarket:auctclaimsel": null,            // payment goes to the auction's seller
    "atomicmarket:cancelauct": null,              // NFT goes back to the auction's seller
    "eosio:refund": "owner",
    "eosio:sellram": "account"
  };
  function guard(actions, actor) {
    if (!W.isName(actor)) throw new Error("No wallet is connected.");
    if (!Array.isArray(actions) || !actions.length || actions.length > 10) throw new Error("Unexpected transaction size.");
    for (const a of actions) {
      const key = a.account + ":" + a.name;
      if (!(key in ALLOWED)) throw new Error("Blocked: " + key + " is not an action this page is allowed to send.");
      const field = ALLOWED[key];
      if (field && s(a.data && a.data[field]) !== actor) throw new Error("Blocked: this action is not for the connected wallet.");
    }
    return actions;
  }

  async function rows(reader, code, scope, table, opts) {
    opts = opts || {};
    const out = []; let lower = opts.lower || "";
    for (let page = 0; ; page++) {
      const body = { code, scope: s(scope), table, json: true, limit: opts.limit || 1000 };
      if (lower !== "") body.lower_bound = lower;
      if (opts.upper) body.upper_bound = opts.upper;
      if (opts.index) { body.index_position = String(opts.index); body.key_type = "name"; }
      const j = await reader.read("rpc", "/v1/chain/get_table_rows", body, { validate: x => { if (!Array.isArray(x.rows)) throw new Error("Incomplete data."); } });
      out.push(...j.rows.filter(r => r && typeof r === "object"));
      if (!j.more || opts.single) break;
      const next = s(j.next_key);
      if (page >= 40 || !next || next === lower) throw new Error("Could not read the whole table.");
      lower = next;
    }
    return out;
  }
  const byName = (reader, code, table, user, field, scope) =>
    rows(reader, code, scope || code, table, { lower: user, upper: user, single: true, limit: 2 }).then(r => r.find(x => s(x[field]) === user) || null);
  const packName = (row, fallback) => { try { const d = JSON.parse(s(row && row.display_data)); if (d && d.name) return W.short(d.name, 70); } catch (e) {} return fallback; };
  const chunk = (list, n) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };
  const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");

  async function find(user, reader, signal, status) {
    if (!W.isName(user)) throw new Error("Enter a valid WAX account name.");
    const items = [], problems = [];
    const add = it => items.push(Object.assign({ status: "ready", txs: [] }, it));
    async function check(label, fn) {
      W.checkCancel(signal); status("Checking " + label);
      try { await fn(); } catch (e) { if (e instanceof W.Cancelled || (signal && signal.aborted)) throw new W.Cancelled(); problems.push(label + ": " + e.message); }
    }

    await check("NFT Hive packs", async () => {
      const mine = (await rows(reader, "nfthivepacks", "nfthivepacks", "unpackpacks")).filter(r => s(r.owner) === user);
      if (!mine.length) return;
      const results = new Set((await rows(reader, "nfthivepacks", "nfthivepacks", "unpackresult")).map(r => s(r.pack_asset_id)));
      const names = {};
      for (const r of mine) {
        const pid = s(r.pack_id);
        if (!(pid in names)) names[pid] = packName((await rows(reader, "nfthivepacks", "nfthivepacks", "packs", { lower: pid, upper: pid, single: true, limit: 1 }))[0], "NFT Hive pack #" + pid);
        const ready = results.has(s(r.pack_asset_id));
        add({ group: "packs", key: "nfthive-" + r.pack_asset_id, title: names[pid], amount: "1 pack", where: "NFT Hive",
          detail: ready ? "Opened but never claimed. Claiming sends the pack's cards to your wallet." : "Opened, but NFT Hive hasn't finished picking the cards yet. Check back later.",
          status: ready ? "ready" : "waiting", button: "Claim cards",
          txs: [[{ account: "nfthivepacks", name: "claimunpack", data: { pack_asset_id: s(r.pack_asset_id) } }]] });
      }
    });

    await check("AtomicHub packs", async () => {
      const mine = (await rows(reader, "atomicpacksx", "atomicpacksx", "unboxpacks", { index: 2, lower: user, upper: user })).filter(r => s(r.unboxer) === user);
      const names = {};
      for (const r of mine) {
        const pid = s(r.pack_id), asset = s(r.pack_asset_id);
        if (!(pid in names)) names[pid] = packName((await rows(reader, "atomicpacksx", "atomicpacksx", "packs", { lower: pid, upper: pid, single: true, limit: 1 }))[0], "AtomicHub pack #" + pid);
        const rolls = (await rows(reader, "atomicpacksx", asset, "unboxassets")).map(x => s(x.origin_roll_id));
        add({ group: "packs", key: "atomicpack-" + asset, title: names[pid], amount: "1 pack", where: "AtomicHub",
          detail: rolls.length ? "Opened but never claimed. Claiming sends the pack's cards to your wallet." : "Opened, but the results aren't ready yet. Check back later.",
          status: rolls.length ? "ready" : "waiting", button: "Claim cards",
          txs: [[{ account: "atomicpacksx", name: "claimunboxed", data: { pack_asset_id: asset, origin_roll_ids: [...new Set(rolls)] } }]] });
      }
    });

    await check("NeftyBlocks packs", async () => {
      const mine = (await rows(reader, "neftyblocksp", "neftyblocksp", "claimassets", { index: 2, lower: user, upper: user })).filter(r => s(r.recipient) === user);
      for (const r of mine) {
        const open = (Array.isArray(r.claims) ? r.claims : []).map((c, i) => (c && !Number(c.is_claimed)) ? i : -1).filter(i => i >= 0);
        if (!open.length) continue;
        add({ group: "packs", key: "nefty-" + r.claim_id, title: s(r.collection_name) + " pack", amount: plural(open.length, "item"), where: "NeftyBlocks",
          detail: "Opened but never claimed. Claiming sends the pack's items to your wallet.", button: "Claim items",
          txs: [[{ account: "neftyblocksp", name: "claim", data: { claim_id: s(r.claim_id), roll_indexes: open } }]] });
      }
    });

    await check("Wombat staking", async () => {
      const staked = await rows(reader, "wombatmaster", user, "staked");
      const active = staked.filter(r => !Number(r.unstaked_at)).map(r => s(r.asset_id));
      const cooling = staked.filter(r => Number(r.unstaked_at) > 0);
      if (active.length) add({ group: "staking", key: "wombat-unstake", title: "Wombat · staked NFTs", amount: plural(active.length, "NFT"), where: "Wombat",
        detail: "Step 1 of 2. Unstaking starts Wombat's waiting period (about 2 days). After that, come back and claim them (step 2).", button: "Unstake",
        txs: chunk(active, 50).map(ids => [{ account: "wombatmaster", name: "unstake", data: { owner: user, asset_ids: ids } }]) });
      const WAIT = 2 * DAY, now = Date.now();
      const ready = cooling.filter(r => Number(r.unstaked_at) * 1000 + WAIT <= now);
      const recent = cooling.filter(r => Number(r.unstaked_at) * 1000 + WAIT > now);
      if (ready.length) add({ group: "staking", key: "wombat-claim", title: "Wombat · unstaked NFTs", amount: plural(ready.length, "NFT"), where: "Wombat",
        detail: "Step 2 of 2. Unstaked " + W.localDate(Math.min(...ready.map(r => Number(r.unstaked_at))) * 1000) + " and never claimed. Claiming returns them to your wallet.", button: "Claim NFTs",
        txs: chunk(ready.map(r => s(r.asset_id)), 50).map(ids => [{ account: "wombatmaster", name: "claim", data: { owner: user, staked_assets: ids } }]) });
      if (recent.length) {
        const due = Math.max(...recent.map(r => Number(r.unstaked_at))) * 1000 + WAIT;
        add({ group: "staking", key: "wombat-wait", title: "Wombat · unstaking", amount: plural(recent.length, "NFT"), where: "Wombat", status: "waiting",
          detail: "Step 2 of 2. Wombat's waiting period ends about " + W.localDate(due) + ". Come back then to claim them.", button: "Claim NFTs",
          txs: chunk(recent.map(r => s(r.asset_id)), 50).map(ids => [{ account: "wombatmaster", name: "claim", data: { owner: user, staked_assets: ids } }]) });
      }
    });

    await check("WaxDAO legacy farms", async () => {
      for (const r of await rows(reader, "waxdaofarmer", user, "stakerzz")) {
        if (s(r.username) !== user) continue;
        const n = Math.max((r.assets || []).length, Number(r.totalstaked) || 0);
        if (!n) continue;
        const unlock = Number(r.unlocktime) * 1000, locked = unlock > Date.now();
        add({ group: "staking", key: "waxdao1-" + r.farmname, title: "WaxDAO legacy farm · " + s(r.farmname), amount: plural(n, "NFT"), where: "WaxDAO (legacy)",
          detail: locked ? "Locked by the farm until " + W.localDate(unlock) + "." : "Unstaking returns your NFTs from this farm to your wallet.",
          status: locked ? "waiting" : "ready", button: "Unstake all",
          txs: [[{ account: "waxdaofarmer", name: "unstakeall", data: { user, farmname: s(r.farmname) } }]] });
      }
    });

    await check("WaxDAO farms", async () => {
      const mine = (await rows(reader, "farms.waxdao", "farms.waxdao", "stakers", { index: 3, lower: user, upper: user })).filter(r => s(r.user) === user);
      for (const r of mine) {
        const ids = (r.asset_ids || []).map(s), farm = s(r.farmname);
        if (ids.length) add({ group: "staking", key: "waxdao2-" + farm, title: "WaxDAO farm · " + farm, amount: plural(ids.length, "NFT"), where: "WaxDAO",
          detail: "Unstaking returns your NFTs from this farm to your wallet.", button: "Unstake all",
          txs: chunk(ids, 50).map(c => [{ account: "farms.waxdao", name: "unstake", data: { user, farmname: farm, asset_ids: c } }]) });
        const rewards = (r.claimable_balances || []).filter(t => W.num(s(t.quantity)) > 0);
        if (rewards.length) add({ group: "staking", key: "waxdao2claim-" + farm, title: "WaxDAO farm rewards · " + farm, amount: rewards.map(t => W.asset(s(t.quantity))).join(" + "), where: "WaxDAO",
          detail: "Stored rewards. If the farm has run out of rewards, the claim may fail.", button: "Claim rewards",
          txs: [[{ account: "farms.waxdao", name: "claim", data: { user, farmname: farm } }]] });
      }
    });

    await check("AtomicMarket", async () => {
      const bal = await byName(reader, "atomicmarket", "balances", user, "owner");
      for (const q of (bal && Array.isArray(bal.quantities) ? bal.quantities : []).filter(v => W.num(v) > 0))
        add({ group: "market", key: "ambal-" + q, title: "AtomicMarket balance", amount: W.asset(q), where: "AtomicMarket",
          detail: "Money held for you by the marketplace (from outbid bids, cancelled offers and sales). Withdrawing sends it to your wallet.", button: "Withdraw",
          txs: [[{ account: "atomicmarket", name: "withdraw", data: { owner: user, token_to_withdraw: s(q) } }]] });
      const api = async (path) => {
        const out = [];
        for (let page = 1; page <= 20; page++) {
          const j = await reader.read("aa", path + "&limit=100&page=" + page, null, { validate: x => { if (!Array.isArray(x.data)) throw new Error("Missing market data."); } });
          out.push(...j.data); if (j.data.length < 100) break;
        }
        return out;
      };
      const price = p => { p = p || {}; const n = Number(p.token_precision); const a = s(p.amount); if (!(n >= 0) || !/^\d+$/.test(a)) return ""; const pad = a.padStart(n + 1, "0"); return W.fmt(pad.slice(0, pad.length - n) + (n ? "." + pad.slice(pad.length - n) : "")) + " " + s(p.token_symbol); };
      for (const o of await api("/atomicmarket/v1/buyoffers?buyer=" + user + "&state=0,4")) {
        if (s(o.buyer) !== user || s(o.market_contract) !== "atomicmarket") continue;
        const seller = s(o.seller) || s(o.recipient);
        const moved = (o.assets || []).some(a => a && (a.burned_at_block != null || (W.isName(s(a.owner)) && W.isName(seller) && s(a.owner) !== seller)));
        const invalid = s(o.state) === "4" || moved;
        add({ group: "market", key: "bo-" + o.buyoffer_id, title: (invalid ? "Invalid buy offer #" : "Open buy offer #") + o.buyoffer_id, amount: price(o.price), where: "AtomicMarket",
          detail: (invalid ? "The seller no longer has the NFT, so this offer can never be accepted." : "Still open. Cancel only if you no longer want it.") + " Cancelling moves the money to your AtomicMarket balance; withdraw it afterward.", button: "Cancel offer", optional: !invalid,
          txs: [[{ account: "atomicmarket", name: "cancelbuyo", data: { buyoffer_id: s(o.buyoffer_id) } }]] });
      }
      for (const o of await api("/atomicmarket/v1/template_buyoffers?buyer=" + user + "&state=0")) {
        if (s(o.buyer) !== user || s(o.market_contract) !== "atomicmarket") continue;
        const tid = s(o.template && o.template.template_id);
        add({ group: "market", key: "tbo-" + o.buyoffer_id, title: "Template offer · #" + tid + ((o.template && o.template.immutable_data && o.template.immutable_data.name) ? " " + W.short(o.template.immutable_data.name, 40) : ""), amount: price(o.price), where: "AtomicMarket",
          detail: "Still open. Cancel only if you no longer want it. Cancelling moves the money to your AtomicMarket balance; withdraw it afterward.", button: "Cancel offer", optional: true,
          txs: [[{ account: "atomicmarket", name: "canceltbuyo", data: { buyoffer_id: s(o.buyoffer_id) } }]] });
      }
      for (const a of await api("/atomicmarket/v1/auctions?buyer=" + user + "&state=3")) {
        if (s(a.buyer) !== user || a.claimed_by_buyer === true || s(a.market_contract) !== "atomicmarket") continue;
        add({ group: "market", key: "ab-" + a.auction_id, title: "Won auction #" + a.auction_id + (a.assets && a.assets[0] ? " · " + W.short(s(a.assets[0].name), 40) : ""), amount: "NFT", where: "AtomicMarket",
          detail: "You won this auction but never collected the NFT. Claiming sends it to your wallet.", button: "Claim NFT",
          txs: [[{ account: "atomicmarket", name: "auctclaimbuy", data: { auction_id: s(a.auction_id) } }]] });
      }
      for (const a of await api("/atomicmarket/v1/auctions?seller=" + user + "&state=1,3")) {
        if (s(a.seller) !== user || s(a.market_contract) !== "atomicmarket") continue;
        const ended = Number(a.end_time) > 0 && Number(a.end_time) < Date.now();
        if (s(a.state) === "3" && a.claimed_by_seller !== true)
          add({ group: "market", key: "as-" + a.auction_id, title: "Sold auction #" + a.auction_id, amount: price(a.price) + " (before fees)", where: "AtomicMarket",
            detail: "Your auction sold but the payment was never collected. Claiming sends it to your wallet, minus marketplace fees and royalties.", button: "Claim payment",
            txs: [[{ account: "atomicmarket", name: "auctclaimsel", data: { auction_id: s(a.auction_id) } }]] });
        else if (s(a.state) === "1" && ended && !s(a.buyer))
          add({ group: "market", key: "ac-" + a.auction_id, title: "Unsold auction #" + a.auction_id + (a.assets && a.assets[0] ? " · " + W.short(s(a.assets[0].name), 40) : ""), amount: "NFT", where: "AtomicMarket",
            detail: "Your auction ended without bids. Cancelling it returns the NFT to your wallet.", button: "Get NFT back",
            txs: [[{ account: "atomicmarket", name: "cancelauct", data: { auction_id: s(a.auction_id) } }]] });
      }
    });

    let account = null;
    await check("WAX account", async () => {
      account = await reader.read("rpc", "/v1/chain/get_account", { account_name: user });
      const r = account.refund_request;
      if (r && (W.num(r.cpu_amount) + W.num(r.net_amount)) > 0) {
        const due = Date.parse(/Z$/.test(s(r.request_time)) ? r.request_time : r.request_time + "Z") + 3 * DAY;
        add({ group: "resources", key: "refund", title: "Unstaked WAX refund", amount: W.fmt(+(W.num(r.cpu_amount) + W.num(r.net_amount)).toFixed(8)) + " WAX", where: "WAX",
          detail: due > Date.now() ? "Available to claim from " + W.localDate(due) + " (3 days after unstaking)." : "Your unstaked WAX is ready. Claiming sends it to your wallet.",
          status: due > Date.now() ? "waiting" : "ready", button: "Claim refund",
          txs: [[{ account: "eosio", name: "refund", data: { owner: user } }]] });
      }
      const free = Math.max(0, Number(account.ram_quota) - Number(account.ram_usage));
      const keep = 8192, sellable = free - keep;
      if (sellable >= 4096) {
        let est = "";
        try {
          const m = (await rows(reader, "eosio", "eosio", "rammarket", { single: true, limit: 1 }))[0];
          const b = W.num(m.base.balance), q = W.num(m.quote.balance);
          if (b > 0 && q > 0) est = "≈ " + W.fmt(Math.round(sellable * q / (b + sellable) * 1e4) / 1e4) + " WAX before the 0.5% fee";
        } catch (e) {}
        add({ group: "resources", key: "ram", title: "Unused RAM", amount: W.fmt(sellable) + " bytes", where: "WAX", ram: { free, keep, sellable },
          detail: "You have " + W.fmt(free) + " bytes of unused RAM. This sells all but 8 KB, which is kept so your wallet keeps working. " + (est ? est + "." : ""), button: "Sell RAM", optional: true,
          txs: [[{ account: "eosio", name: "sellram", data: { account: user, bytes: sellable } }]] });
      }
    });

    return { user, asOf: Date.now(), items, problems };
  }

  global.Claim = { find, guard, ALLOWED };
})(window);
