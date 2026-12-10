# notes.markets: overview

**One line:** structured notes on stocks and crypto, collateralised by tokenized stocks, on four testnets. Anyone
issues a note and raises the home chain's dollar (USDG on Robinhood Chain, USDC on Base, a test USDT on BNB Chain)
against collateral: a stock token pledged on the note's own chain, or one that stays locked on Robinhood Chain, Base,
BNB Chain or Solana and is carried by Chainlink CCIP with no bridge and no wrapped token. An investor on Solana can
buy a Base note with USDC and be paid on Solana. Chainlink CRE fixes every price; the contract enforces every payment.

- **Site:** https://notes.markets · **App:** https://notes.markets/app
- **Code:** https://github.com/adappterxyz/StratosNotes-Robinhood
- **Investor deck:** [PITCH.md](PITCH.md) · **Demo video script:** [DEMO-SCRIPT.md](DEMO-SCRIPT.md) ·
  **Demo walkthrough:** [DEMO.md](DEMO.md)
- **How the money works:** [NOTE-ECONOMICS.md](NOTE-ECONOMICS.md) · **ERC-20 notes and claims:**
  [ERC20-NOTES.md](ERC20-NOTES.md) · **Alerts and email binding:** [NOTIFICATIONS.md](NOTIFICATIONS.md) ·
  **Security:** [SECURITY.md](SECURITY.md) · **Runbook:** [DEPLOY.md](DEPLOY.md)
- **What is deployed and what has run, per network and asset:** [STATUS.md](STATUS.md).
- **Where a note's collateral and investors can be, interactive:** https://notes.markets/reach/
- **Collateral on another chain** ([CROSS-CHAIN.md](CROSS-CHAIN.md)) · **BNB Chain and bStocks** ([BNB-CHAIN.md](BNB-CHAIN.md),
  [ATLAS-CMC.md](ATLAS-CMC.md)) · **Stocks on Base** ([BASE-STOCKS.md](BASE-STOCKS.md)) · **Solana** ([SOLANA.md](SOLANA.md)) ·
  **Selling a note to another chain** ([HUB-AND-SPOKES.md](HUB-AND-SPOKES.md)).
- **Team:** Kwang, solo founder; involved in the MAS Project Guardian tokenized structured note pilot at Marketnode.
- **Recognition:** Best Use of Chainlink CRE at the TOKEN2049 Origins hackathon (the earlier Solana build); top 5 overall
  at BNB Hack Bangkok 2026, Binance's hackathon (stock tokens on BNB Chain, [ATLAS-CMC.md](ATLAS-CMC.md)).
- **Earlier builds:** Solana, TOKEN2049 Origins hackathon, won Best Use of Chainlink CRE (https://sp.stratoslab.app); an earlier EVM build
  (notes on another chain, collateral locked on Robinhood Chain over Chainlink CCIP), whose records are kept in
  [archive/](archive/) and `deployments/archive/arbitrum-build/`.

## Where it runs

Notes run on three EVM testnets: **Robinhood Chain testnet** (chain id 46630), **Base Sepolia** (84532) and **BNB Chain
testnet** (97). Each note lives on one of them, its home chain: issuance, subscriptions, the note's ERC-20 units, the
escrow, coupons, redemption, default, and every Chainlink CRE report (written through the chain's KeystoneForwarder;
with the CRE simulator, through its MockKeystoneForwarder) happen there. **Solana devnet** is not a home chain: it
holds collateral for Base notes and is where a Solana investor buys and is paid. Mainnets are only read, for prices.

| What | Robinhood Chain testnet | Base Sepolia | BNB Chain testnet | Solana devnet |
|---|---|---|---|---|
| Notes (FlowEngine, NotesLens, NoteToken) | `deployments/robinhood-testnet.json` | `deployments/base-sepolia.json` | `deployments/bnb-testnet.json` | none: a Base note is sold here through the hub (`deployments/solana/devnet.json`) |
| Cash | Paxos USDG (6 decimals) | Circle USDC (6 decimals) | notes.markets' test USDT (18 decimals) | Circle's devnet USDC |
| Stock tokens | Robinhood's TSLA, AMZN, AMD, PLTR | stand-ins for Coinbase's B20 tokens: TSLAc, AMZNc, NVDAc, AAPLc, MSFTc, METAc | stand-ins for Binance's bStocks: TSLAB, NVDAB, AAPLB, MSFTB, AMZNB, GOOGLB, METAB | a test copy of TSLAx (xStocks) |
| Other collateral in the note | USDG, WETH | USDC, WETH | USDT | |
| Collateral locked on another chain (receipts via CCIP) | from Base and BNB Chain | from Robinhood Chain, BNB Chain and Solana | from Robinhood Chain and Base | |
| Physical delivery | TSLA, AMZN, AMD, PLTR or WETH | the B20 stand-ins or WETH | the bStock stand-ins | |

Every address, and what has actually run on each network, is in [STATUS.md](STATUS.md).

All collateral is valued by Chainlink after a haircut (default 100% for dollars, 70% ETH, 60% stocks), the same
whether it is pledged locally or locked on the other chain.

| What | Where |
|---|---|
| Equity prices | Chainlink feeds on Robinhood Chain mainnet (TSLA, AMZN, AMD, PLTR, NVDA, AAPL, SPY, META, MSFT, GOOGL, COIN), read by CRE over its HTTP capability (JSON-RPC `eth_call`) |
| Binance's stock tokens as underlyings (BNB Chain) | Atlas's on-chain price of the token, written only when CoinMarketCap's price agrees ([ATLAS-CMC.md](ATLAS-CMC.md)) |
| Crypto prices | Chainlink ETH/USD, BTC/USD, SOL/USD on Ethereum mainnet |
| Cash-settled only | BTC (synthetic), SOL, NVDA, AAPL and the other stocks with no token on the note's chain (every stock on Base); NFLX is held only (no feed) |

## The problem

A structured note turns a market view into an outcome agreed upfront: yield while prices stay in a range, capital
protection with some upside, exposure to a stock or a basket on defined terms, or a hedge. Banks issue them with a
calculation agent and a paying agent and weeks of structuring; investors buy where the bank sells. DeFi's yield
products are mostly vaults with rolling strategies, with no fixed term sheet or independent calculation agent. And
holders of tokenized stocks can't raise money against them without selling.

## What it does

1. **Design** (Issue): three ways in. Start from a note (one issued recently on the current engine, or a ready-made
   one: ten seeded, four of them on stocks), the product wizard (fixed coupon note, reverse convertible, phoenix with
   memory, snowball, principal-protected; one underlying or a worst-of basket; cash settlement, or physical delivery of
   the stock token or WETH), or a sentence to the AI. Each ends on a review that draws the note's BPMN workflow, the
   source of truth the compiler turns into the on-chain definition. The advanced BPMN editor opens from a review with
   that workflow loaded, never blank. Every edit passes the validator and compiler.
2. **Issue**: this issuance's size, dates, settlement lag and grace period (0-7 days), the collateral ratio and
   haircuts, and the collateral itself: pledged straight into the note's escrow on its chain, or locked in the vault
   on the other chain (Robinhood's stock tokens locked on Robinhood Chain for a Base note; USDC or WETH locked on
   Base for a Robinhood Chain note) with the receipts pledged once CCIP delivers them. The issuer picks the network in
   the issue wizard. The book opens on the marketplace.
3. **Sell**: anyone with a verified email swaps the note's cash token (USDG or USDC) for units in one transaction until the strike date; the USDG is
   the issuer's at once (the funds the note raises). Holders transfer units.
4. **Observe, fund and pay**: CRE fixes the strike and observes every date, pricing the collateral too (margin call
   below the requirement). Each observation fixes what is owed; the issuer funds it into escrow before the payment
   date; funded, CRE pays it into the note and holders claim it (or the issuer's bot pushes it); not funded through
   grace, the note defaults and the holders are paid from escrow pro rata: what they are owed (the missed payment
   plus par), the rest back to the issuer (or everything, under the `all-to-holders` default rule). After the final
   payment the collateral is released to the issuer. Below a knock-in, a physical note delivers units ÷ strike of the
   (worst) underlying's token, funded the same way.

All of it is drawn in each note's BPMN (Fund Payment windows, payment dates, "Funded?" checks, grace, default and
release), and the validator refuses any payment that isn't paid from escrow behind a funding check, so canvas edits
and AI drafts can't create an unfunded payment. Worked example: [NOTE-ECONOMICS.md](NOTE-ECONOMICS.md).

## Architecture

```
template / term sheet / AI / canvas -> BPMN -> compiler -> definition (bytes, content-addressed)
                                                                  |
      FlowEngine on Robinhood Chain testnet | FlowEngine on Base Sepolia (one contract per chain; collateral in escrow)
   HomeGateway + receipts on each  <──── Chainlink CCIP ────>  RemoteVault on the other chain (locked collateral)
   issuer: pledge, fund, top up -> escrow (engine-held) -> pay holders | default: escrow to holders | release
   verified email -> salted-hash attestation (EIP-712, verifier) -> required to issue, subscribe, receive units
               ^ onReport via KeystoneForwarder (robinhood-testnet, ethereum-testnet-sepolia-base-1)
Chainlink feeds (crypto: Ethereum mainnet; equities: Robinhood Chain mainnet over HTTP) -> CRE notes-keeper-evm
                (observations, collateral prices, deadlines, gateway flushes, vault backing checks)
notes.markets = one Cloudflare Worker: landing, app, AI (Workers AI), email (Cloudflare Email Service), API on D1,
                                   indexer and notifier on a one-minute cron
```

## Smart contracts

`packages/evm-engine`: one engine (`FlowEngine.sol`, v4) runs every note from a content-addressed definition. Note
units are ERC-20s (`NoteToken`, verified-only transfers). Payouts through one accumulator: claim by default with a
hash receipt per claim, push opt-in; a coupon report costs about 393k gas for 10 or 1,000 holders. Custom errors,
`ReentrancyGuard`, `SafeERC20`, `Ownable2Step`, `Pausable`. Reports accepted only from the forwarder, every oracle
value bounds-checked. Every product timeline is checked against the reference payoff in Foundry. The same engine runs
on all three EVM chains. The cross-chain contracts (`HomeGateway`, `RemoteVault`, `RemoteReceipt`) carry collateral
between them, one gateway–vault pair per direction, tested on Chainlink Local and on forks of the chains' real CCIP
routers; `HomeGatewayV3` and the `notes_vault` program do the same for Solana, and `NoteHub` with the `notes_access`
program sells a note to Solana investors ([HUB-AND-SPOKES.md](HUB-AND-SPOKES.md)).

**Issuer behaviour, on the engine** (`forge test`; each timeline replayed and every holder's cash, delivered tokens
and collateral checked against the reference `simulateNote`):

| Scenario | Outcome |
|---|---|
| Funds every payment (13 product timelines; one funds in two deposits, all fund early) | the reference payoff; collateral released |
| Misses coupon 3 (phoenix) | default at the end of grace; owed 1,075 > 1,000 USDC collateral: all of it to the holders pro rata |
| Funds coupon 3 late, inside grace | cured: paid, runs to maturity |
| Half-funds the redemption (FCN, knocked in) | default; holders share the half and the collateral |
| ETH collateral falls 40%, margin call topped up | cured; continues; collateral released |
| ETH collateral falls 40%, not topped up | default; holders receive the ETH in kind |
| USDC + ETH collateral (1.2x), misses coupon 2, `cap-at-owed` | default; holders take the coupon + par (USDC first, then ETH at its price), the rest of the ETH back to the issuer |
| The same, `all-to-holders` | default; both distributed in kind, pro rata |

## Evidence

Notes have run from issuance to their end on all three EVM testnets, every price and payment written by Chainlink
CRE, and a Base note has been sold to and paid out on Solana. The full record, with transactions, is in
[STATUS.md](STATUS.md). In short:

- **Robinhood Chain testnet** (engine live since 2026-10-25): notes on TSLA/NVDA and ETH/BTC in USDG; one held to
  maturity, one called early, and the missed-payment path, where the note defaults and holders are paid from the
  collateral.
- **Base Sepolia** (2026-11-07): notes on TSLA backed by TSLAx locked on Solana and by TSLAc on Base; a clean
  redemption, a default paid in the collateral, and both kinds of payout claimed from Solana.
- **BNB Chain testnet** (2026-11-17): notes on Binance's stock tokens, priced by Atlas and checked against
  CoinMarketCap.
- **Solana devnet** (2026-12-03): TSLAx locked and released through Chainlink's router; subscriptions and claims
  through the hub.

The earlier builds ran the same engine design on public testnets too: a TSLA/NVDA worst-of phoenix on Robinhood Chain
testnet (autocalled at observation 2, 1.050 per unit) and an ETH/BTC phoenix on another testnet (held to maturity,
1.075 per unit). Their transactions are in [archive/evidence.json](archive/evidence.json), and the first cross-chain
proof (TSLA locked on Robinhood Chain backing a note on another chain) in [CROSS-CHAIN.md](CROSS-CHAIN.md).

## Honest limits

- **Not audited.** The engine is at 23,384 of 24,576 bytes; new features go into libraries or separate contracts.
- **CRE in the simulator.** CRE runs in Chainlink's simulator with `--broadcast`, writing real testnet transactions
  through each chain's MockKeystoneForwarder, until we have DON deploy access. On the public testnet RPC
  the keeper reads note state at the latest block; the engine re-checks every step on-chain.
- **No CRE on Robinhood Chain mainnet** yet: CRE cannot write there. A fallback keeper (off by default, labelled on
  every report, `services/keeper-fallback`) exists for chains CRE doesn't reach.
- **Testnet assets.** Real testnet tokens where they exist, labelled stand-ins where they do not (the stock tokens
  on Base Sepolia and BNB Chain testnet, BNB Chain's USDT, TSLAx on Solana devnet): cash is Paxos testnet USDG on
  Robinhood Chain and Circle testnet USDC on Base; ETH collateral and delivery is each chain's canonical WETH; Robinhood's TSLA, AMZN, AMD and PLTR are
  collateral and deliverable on Robinhood Chain, and collateral for Base notes when locked there (NFLX is held only:
  no feed). Paxos, Circle and the stock tokens' issuer can pause, freeze or seize ([SECURITY.md](SECURITY.md)). BTC is
  synthetic (priced, cash-settled).
- **Cross-chain latency.** Each CCIP message waits for its source chain's finality, roughly 15–25 minutes: collateral
  on the other chain is locked well before the strike, and such notes need a grace period of hours.
- **Equity feeds** follow NYSE hours with a 24 h heartbeat; notes accept a 4-day-old round so weekends don't block
  them.
- **Corporate actions.** Splits and reinvested dividends are handled through each token's multiplier
  ([CORPORATE-ACTIONS.md](CORPORATE-ACTIONS.md)); mergers, delistings and spin-offs are not, and cash dividends are
  not passed to holders. A stock price check waits while an issuer applies an action.
- **bStock prices.** A bStock on BNB Chain is valued from the stock's Chainlink price and the token's multiplier, not
  from its own market price; the two can differ, mostly when the US market is closed.
- **One price per check.** A check uses the feed's latest price, or, if the issuer sets a fixing window (15 to 60
  minutes), the time-weighted median over it, so a brief spike does not set a fixing. Options on top: a closing
  price for US stocks (the token's price at 16:00 New York, not the exchange's official close; no holiday calendar)
  and a disruption rule that postpones a check during a violent move, at most twice
  ([UNDERLYINGS.md](UNDERLYINGS.md)).
- **Margin** is checked at each observation, not continuously.
- **Email checks can be bypassed in principle.** The email requirement is on-chain, but the attestation is signed by
  our verifier key: whoever holds it can attest addresses. It needs a KMS or multisig before mainnet.
- **Limits per note:** up to 64 holders, 12 observations, 3 underlyings, 3 collateral assets.
- **Not cleared for retail.** Structured notes are securities in most jurisdictions; the testnet product isn't
  cleared for retail distribution.

## What's next

1. Audit and hardening on testnet.
2. First issuers on real stock tokens: raise dollars against a stock without selling it.
3. Desks on the EVM chains, so an investor on Robinhood Chain or BNB Chain can buy a note that lives on Base, as a
   Solana investor can today ([HUB-AND-SPOKES.md](HUB-AND-SPOKES.md)).
4. Compliance layer and distribution partners; mainnet once the audit is in place and Chainlink CRE can write where
   the note lives.
