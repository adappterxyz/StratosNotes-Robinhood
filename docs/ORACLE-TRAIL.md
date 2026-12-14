# The record a price leaves on-chain

Every fixing of a note (start price, coupon check, barrier, collateral value) is written by the keeper in one
transaction: the report carries the note, the step and the values, the engine checks each value against the note's
bounds, runs the step and everything that follows, and emits `ReportProcessed(pid, step, values, reporter)`.

From the build of 14 December 2026 the same report also says where each value came from.

## The source record

After the values, the report carries one record per value (`packages/core/src/report-sources.ts`):

| Field | Meaning |
| --- | --- |
| chain id | The chain the feed is on (0 for a Solana mint) |
| feed | The feed contract |
| Atlas id | Atlas's feed number in its Multi-Feed contract (0 for any other feed) |
| block | The block the feed was read at (0 when read at the chain's finalized block, whose number the keeper does not get) |
| round | The feed's round; for Atlas, the time it aggregated the price |
| updated at | When that reading was written |
| second source | The CoinMarketCap price the Atlas price was checked against, in the feed's decimals |
| flags | 1: the value is a fixing over a window of readings ending with this one. 2: the value is a token's share multiplier |

The record is in the transaction's input data, inside the call the forwarder makes to the engine. The engine does not
read it and no event repeats it.

## Checking one

```bash
npx tsx scripts/fixing-source.ts bnb-testnet <tx hash>
```

prints each record and repeats the read: an `eth_call` of the feed at the recorded block. For an Atlas price it
compares the answer, the aggregation time and the value written. This is the way back to an Atlas reading: Atlas
keeps only its latest price on-chain, so the block is what identifies the one that was used. An old block needs an
archive node (`RPC_56=<url>`); the public BNB Chain RPC keeps recent state only.

## What it proves and what it does not

- It proves nothing by itself. The record is the keeper's statement. The check is the repeat read: when the feed
  returns the same reading at that block, the value the note was fixed on is the oracle's value at that block.
- The CoinMarketCap figure cannot be repeated on-chain. It can be compared with CoinMarketCap's five-minute history
  of the token for that time.
- A value fixed over a window (flag 1) is a median of past readings. The record names the latest of them only.
- Feeds read through CRE's own contract read (Ethereum, Arbitrum One, Base) carry the round and its time, not the
  block: their past rounds stay readable by number, so the round is the pointer.
- Who signed the report is unchanged: today the keeper runs in Chainlink's simulator and submits with its own key
  through a mock forwarder (docs/STATUS.md).
- The fallback keeper (`services/keeper-fallback`, not running) does not write records yet.
- No fixing with a record has been written on a live chain yet.
