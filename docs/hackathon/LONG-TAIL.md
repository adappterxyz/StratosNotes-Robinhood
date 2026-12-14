# Long Tail (CoinGecko API × Superteam)

This repository is the notes.markets entry for the Long Tail hackathon, track
[Trading & Financial Markets](https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/).

## The entry

A collateral monitor for tokenized stocks on Solana. Before a stock token is used as collateral for a structured
note, the monitor flags thin liquidity, concentrated ownership and stale prices, from CoinGecko data:

1. **Discover** Solana stock tokens from CoinGecko's tokenized-stock and xStocks categories.
2. **Match** each token by its Solana mint and read its quoted price and 24-hour volume.
3. **Onchain health**: pool liquidity and holder concentration per mint, from CoinGecko's onchain endpoints.
4. **Flag** thin liquidity, concentrated ownership, or both. Stale or missing data is shown as such, never as clear.

The flags help an issuer decide what to review. They do not approve collateral.

Built on 13 December 2026 and run against live CoinGecko data: see the [README](../../README.md). It is not yet
deployed to notes.markets, and no demo video exists.

## What is new and what is not

The rules let an existing project enter only with a new, clearly separate feature built from 1 December 2026.

- The tag `pre-long-tail` marks notes.markets as it stood before the monitor: structured notes on Base Sepolia,
  Robinhood Chain testnet, BNB Chain testnet and Solana devnet. None of that is the entry.
- The monitor is everything after the tag, other than this file: `git log pre-long-tail..HEAD`.

## What a submission needs

From the track listing, read on 13 December 2026. Submission is through Superteam Earn; other listings give the
deadline as 15 December 2026, 23:59 UTC, and winners are announced on 22 December.

- A live app or demo link, a public GitHub repo, and a demo video of at most 3 minutes.
- A README with setup steps and an `.env.example` (no real keys), a "How CoinGecko API is used" section, a "How
  Solana is used" section, 2 to 4 screenshots or GIFs, and what was built from 1 December onward.
- CoinGecko data attributed wherever it is shown.
- CoinGecko data must be core to the product, and the project must use Solana.
- Leaked API keys or fabricated results disqualify an entry. So do mock-ups without a working build.

Judging: usefulness, CoinGecko data at work, execution (a judge can run it from the README), Solana integration,
design and demo.
