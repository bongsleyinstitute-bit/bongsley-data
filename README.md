# Bongsley Institute data

Data for [bongsleyinstitute.com](https://www.bongsleyinstitute.com).

- `data/dead-wallets.json` — results of the daily **Dead Wallet NFTs** scan, used by
  https://www.bongsleyinstitute.com/tools/dead-wallets/
- `scripts/scan.mjs` — the scan. It runs every day through GitHub Actions
  (`.github/workflows/daily-scan.yml`) using the tool's code and settings from the live website.

To run a scan by hand: **Actions** tab → **Daily dead wallet scan** → **Run workflow**.
