# notes.markets: investor deck

Pre-seed deck for notes.markets. Fourteen slides, written to read on their own; the speaker notes are the voice-over
for a live pitch. The visual deck is [landing/public/pitch/index.html](../landing/public/pitch/index.html), served at
notes.markets/pitch (N for notes, F to present); this file follows it slide for slide, so change both together.
Everything here runs on testnets: notes on Robinhood Chain, Base Sepolia and BNB Chain testnet, with collateral and
investing from Solana devnet. Nothing is on mainnet and nothing is audited yet. No users, volume or revenue are
claimed.

Tone follows the landing page: describe terms and risks, never promise outcomes. Payments are funded by the issuer
and run by Chainlink CRE; a missed payment sends the pledged collateral to holders, up to its value.

## Slides

**1 · Title.** *A bespoke instrument for every market.* On-chain structured notes, live in minutes. Collateralize,
mint, raise stablecoins, and let oracles and automation handle every fixing and coupon. Three facts: 155 underlyings
(stocks, stock tokens, crypto, FX and gold, priced by Chainlink and Atlas) · one engine (every product is data on one
contract, not a new deploy) · on four testnets (Robinhood Chain, Base, BNB Chain and Solana), not audited yet.
> Notes: notes.markets lets anyone issue a structured note on-chain in minutes, on any of 155 prices: stocks, crypto,
> FX, gold and tokenized stocks. The issuer pledges collateral, mints the note, raises stablecoins from investors, and
> every fixing and coupon runs on schedule with no manual step. It is on four testnets: notes run on Robinhood Chain,
> Base and BNB Chain, and from Solana an issuer can pledge tokenized stocks and an investor can buy with USDC.

**2 · Problem.** Structured notes are a bank-only product. Weeks to structure · trust the bank's calculation agent ·
unsecured issuer credit · six-figure tickets, sold only where the bank distributes. And on-chain: tokenized stocks now
trade on Robinhood Chain, Base, BNB Chain and Solana; their holders can't raise against them or earn on them without
selling, and on-chain investors mostly get variable vault yields, not a term sheet.
> Notes: Structured notes are a large, established product, but issuing one is a bank's job: weeks of structuring, a
> calculation agent the investor has to trust, unsecured issuer credit, and tickets sized for private-bank clients.
> Meanwhile tokenized stocks are now on-chain on several chains, and their holders have no way to raise money against
> them, or earn a premium on them, without selling.

**3 · Solution.** Issuers raise in minutes. Chainlink runs the note. Collateralize and mint (issuer: set the terms,
pledge collateral into the note, mint the units) → subscribe (investors: stablecoins in, ERC-20 note units out;
proceeds fund the issuer) → fix and pay (Chainlink CRE: strike, every observation and each payment step, on schedule)
→ if a payment is missed, holders take the pledged collateral, up to its value.
> Notes: On notes.markets the issuer does the work a bank desk used to do, in minutes. They set the terms, pledge
> collateral into the note and mint it. Investors subscribe in the chain's stablecoin. Chainlink CRE fixes the strike,
> reads every observation and runs each payment step on schedule. The issuer funds each payment; if they miss one, the
> pledged collateral goes to holders, up to its value.

**4 · Product.** Three ways to a term sheet, one readable workflow. Start from a recent note or a ready-made template
(fresh dates, same terms) · the product wizard (product type, coupon, barriers, schedule, fixing rule and collateral)
· describe it to the AI (missing terms come back as questions). The workflow is readable by non-programmers and
compiled to the on-chain definition; investors see it read-only, with each step's live values. Families:
phoenix/autocall, fixed coupon/reverse convertible, snowball, principal-protected, worst-of baskets.
> Notes: There are three ways to issue: start from a recent note or a ready-made template, use the product wizard, or
> describe the note to the AI. The wizard also sets how each price is fixed, and shows how the same terms would have
> done on past prices. Every note is a workflow diagram, BPMN, that a non-programmer can read: it's the source of
> truth, compiled to the on-chain definition. Investors see the same diagram, with each step's live values, read-only.

**5 · Why now.** The stocks are on-chain; the back office can be automated. Stock tokens on four chains: a stock token
can back a note and be delivered at maturity, and collateral can stay locked on another chain (xStocks on Solana back
a note on Base). Collateral whitelist: USDG, USDC, WETH, TSLA, AMZN, AMD, PLTR, plus 14 test copies. 155 USD prices as
underlyings: Chainlink CRE runs each payment step; Binance's stock tokens are priced by Atlas, and only when
CoinMarketCap agrees.
> Notes: Two things changed. Tokenized stocks now exist on Robinhood Chain, Base, BNB Chain and Solana, so a note can
> take a stock token as collateral and deliver it at maturity; collateral can also stay locked on one chain and back a
> note on another, which is how xStocks on Solana back a note on Base. And the calculation and paying agent can be
> automated: Chainlink CRE runs each payment step. For Binance's stock tokens, Atlas sets every price around the clock
> and CoinMarketCap has to agree before it is written. 155 prices can be an underlying. On Base, BNB Chain and Solana
> testnets the stock tokens are our own test copies; the prices are the real mainnet ones.

**6 · Technology.** One engine runs every note; products are data. 619 tests (462 unit, 157 contract) · every product checked against its reference
payoff · 393k gas per coupon at 10 or 1,000 holders (one accumulator per note; holders claim with a receipt) · a new
product needs no redeploy (a content-addressed definition on the same contract) · the same workflow compiles to Daml
for Canton. ERC-20 note units, transferable only to wallets with a verified email (salted hash on-chain); reports
accepted only from the Chainlink forwarder, every price bounds-checked; stock tokens: Atlas sets the price,
CoinMarketCap must agree, or the check waits; median, US-close and postponement rules per note. Not audited yet: the
audit is the first use of the round.
> Notes: The moat is the engine. One contract runs every note from a content-addressed definition, so a new product or
> a new underlying ships as data, without a new contract. Note units are ERC-20 tokens that move only between wallets
> with a verified email. Payouts are one accumulator per note, so the cost of a coupon doesn't grow with the number of
> holders. Every product is checked against a reference payoff. Stock-token prices need two sources to agree before
> they are written, and each note can fix on a median, on the US close, and postpone a check during a violent move.
> The same workflow also compiles to Daml for Canton, our institutional path. It's not audited yet; that's the first
> use of the round.

**7 · Traction.** Built, live on testnet, and run end to end. TOKEN2049 Origins: Best Use of Chainlink CRE (earlier
Solana build of the same engine) · 24 Oct 2026: TSLA note paid in full on the earlier build (strike fixed by Chainlink
CRE, collateral released; the default path ran too) · Nov–Dec 2026: four chains (Robinhood Chain, Base and BNB Chain
testnets, then Solana devnet; cross-chain collateral run) · Nov 2026: five stock-token notes on BNB Chain, end to end,
priced by Atlas and confirmed by CoinMarketCap · 27 Nov 2026: BNB Hack Bangkok, top 5 and prize winner in the
CoinMarketCap × Atlas track. App live at notes.markets, open to any verified wallet; 8 ready-made notes plus the
wizard and AI issuance. No users, volume or revenue yet. Testnet only, not audited.
> Notes: What's real today: the full product is live on three testnets, and Solana is the fourth chain. Tokenized
> stocks locked on Solana have backed a note on Base on testnet, and a note on Base has been bought from a Solana wallet
> with USDC on testnet. Being paid out on Solana is built and deployed, with its first live run still to come. Notes have been issued, subscribed, fixed and run through
> their schedule, including the missed-payment path, where the note defaults on-chain as designed. On BNB Chain, five
> notes on Binance's stock tokens ran from start price to redemption on Atlas and CoinMarketCap prices. That build
> finished in the top 5 at BNB Hack Bangkok and won a prize in the CoinMarketCap and Atlas track. Earlier, a Solana
> build of this engine won Best Use of Chainlink CRE at the TOKEN2049 Origins hackathon. No users or revenue yet: this
> round funds the audit and the first real notes.

**8 · Business model.** Transparent fees, on every term sheet. 50 bps of notional sold, to issue · 25 bps a year of
outstanding notional, to service (minimum USD 50 a period) · versus roughly 1–3% embedded in a bank note (an
approximate industry figure: say "roughly"). In-house issuance pays no platform fee.
> Notes: We charge 50 basis points of the notional sold to issue, and 25 basis points a year on outstanding notional
> to service. Every fee is on the term sheet, against roughly one to three percent embedded in a typical bank note;
> that range is an approximate industry figure. Our own in-house notes pay no platform fee.

**9 · Why a note.** A loan with a floor, on tokens that have no options market. For a holder of stock tokens, against
options and a backed loan: cash now without selling (note: the full amount subscribed; options: a small premium only;
loan: the amount borrowed) · repay less if the stock collapses (note: yes, below the barrier; options: only by buying
puts; loan: no) · no overnight liquidation (note: checked on set dates, with time to top up; loan: liquidated on any
sharp drop) · works on stock tokens today (note: on testnet, on four chains; options: almost no on-chain market;
loans: a few tokens, a few venues). The cost: a coupon, more collateral than is raised, and investors must subscribe.
Availability of options and loans on stock tokens is our reading of the market, Nov 2026.
> Notes: Why would a holder of stock tokens issue a note, when they could borrow against the tokens or trade options?
> Three things. Like a loan, the note gives cash now without selling. Unlike a loan, the issuer repays less if the
> stock collapses, and collateral is checked on set dates with time to top up, so there is no overnight liquidation.
> And unlike options, it works on stock tokens today and raises real money. The honest costs: a coupon, more
> collateral than is raised, and investors have to subscribe.

**10 · Access.** Anyone with the collateral can issue; anyone with a wallet can invest. To issue (at a bank: a
structuring desk, a balance sheet, a hedging desk and weeks of paperwork): pledge stock tokens or stablecoins, set
terms from a template, the wizard or one sentence, no hedging desk (the holding is the hedge). To invest (at a bank: a
private-bank account, fees inside the price, trust in the bank's credit): subscribe from a wallet with stablecoins,
see collateral, terms and every fee on-chain first, hold a standard token. Reach: the notes.markets marketplace
(live), then wallets and exchange apps, licensed partners for retail, Canton for institutions. Say the limit: open on
testnet today; on mainnet, access follows each market's rules, professional participants first, retail only through
licensed partners.
> Notes: This is the opening in one slide. At a bank, issuing a note takes a structuring desk, a balance sheet and a
> hedging desk, and buying one takes a private-bank account. Here, the issuer needs only the collateral: they pledge
> stock tokens or stablecoins, set terms from a template, the wizard or a sentence, and the note is live in minutes.
> The investor needs only a wallet and stablecoins: they subscribe on the marketplace, see the collateral locked in
> the note, and are paid automatically. The unit is a standard token, so it can sit in any wallet. Be clear about the
> limit: this is open on testnet today. On mainnet, who may issue and buy follows each market's rules, professional
> participants first and retail only through licensed partners.

**11 · Go-to-market.** Start where the collateral already sits. 1 Seed: our own notes on mainnet, fee-free, so the
marketplace opens with supply and a payment record · 2 Wedge: holders of stock tokens (exchanges, market makers,
treasuries, funds, large holders), reached directly: cash without selling, less to repay if the stock falls · 3
Expand: desks, family offices and treasuries issuing for their own clients, where permitted · 4 Distribute: wallets
and exchange apps list the notes; licensed partners for retail; Canton for institutions. Every note that pays on time
is the sales material for the next issuer. Metrics: notional issued, repeat issuers, subscribers per note, on-time
funding rate.
> Notes: The order matters. A marketplace with no notes sells nothing, so we go issuers first, and we start as the
> first issuer ourselves: in-house notes on mainnet, fee-free, so there is supply and a payment record from day one.
> The first outside issuers are whoever already holds stock tokens: exchanges, market makers, treasuries, funds and
> large holders. For them a note is cash without selling, and they repay less if the stock falls. Then TradFi desks,
> family offices and corporate treasuries issue for their own clients, where they are permitted to. Investors come
> through distribution we don't have to build: wallets and exchange apps that list the notes, licensed partners for
> retail, and Canton for institutions. Each note that pays on time is the sales material for the next issuer.

**12 · Market.** A $2 trillion bank product, not yet on-chain.
- $1.94T structured products sold worldwide in 2025, up from $691B in 2021
  ([Structured Retail Products, 30 Oct 2026](https://www.structuredretailproducts.com/insights/85220/global-structured-products-on-course-for-us23-trillion-record-as-stock-linked-sales-surge)).
- $2.55T outstanding globally (SRP, cited by
  [Numerix, 6 May 2026](https://www.numerix.com/resources/blog/structured-products-global-trends-market-forces-and-what-comes-next)).
- ~$225B US structured notes issued in 2025 (TP ICAP's head of structured products, Americas, in
  [Markets Media, 6 Mar 2026](https://www.marketsmedia.com/tp-icap-debuts-ats-for-u-s-structured-note-trading/)).
- ~$3B tokenized equities in Sept 2026, up from under $1B in January (RWA.xyz data via KuCoin News, Sept 2026): the
  collateral side.
> Notes: Structured products are one of the largest product lines in private banking: about 1.94 trillion dollars sold
> worldwide in 2025, nearly triple 2021, and about 2.55 trillion outstanding, per Structured Retail Products. The US
> alone issued about 225 billion dollars of structured notes last year. None of it is on-chain. Meanwhile tokenized
> stocks grew from under a billion dollars to about three billion during 2026. notes.markets sits where those meet:
> the bank product, issued on-chain against tokenized collateral.

**13 · Roadmap.** Audit, mainnet, then the first issuers. Done: the testnet product (engine and app on four chains,
155 underlyings, two-source prices, AI issuance) · 1 independent audit (the engine and the note token) · 2 mainnet
with real stock tokens (Robinhood Chain and BNB Chain; in-house notes first) · 3 first outside issuers (holders of
stock tokens: exchanges, market makers, treasuries) · parallel: institutions on Canton (the same workflows, compiled
to Daml).
> Notes: The roadmap is short. First the independent audit. Then mainnet with the real stock tokens, with our own
> notes as the first supply. Then the first outside issuers: holders of stock tokens. And in parallel, the
> institutional path on Canton, where the same workflow already compiles to Daml.

**14 · Team and ask.** Raising a USD 500k pre-seed. Kwang, solo founder: involved in the MAS Project Guardian
tokenized structured note pilot at Marketnode; built this product, the earlier build that won Best Use of Chainlink
CRE at the TOKEN2049 Origins hackathon, and the build that finished top 5 and won the Atlas track prize at BNB Hack
Bangkok 2026; Canton Network validator from the Canton accelerator. Use of funds: independent audit, mainnet launch,
in-house issuance to bootstrap liquidity.
> Notes: I'm Kwang, the solo founder. I was involved in the MAS Project Guardian tokenized structured note pilot at
> Marketnode, built the earlier version that won Best Use of Chainlink CRE at the TOKEN2049 Origins hackathon and the
> build that won a prize in the CoinMarketCap and Atlas track at BNB Hack Bangkok, and run a Canton Network validator
> from the Canton accelerator. I'm raising a 500 thousand dollar pre-seed for the audit, the mainnet launch, and
> in-house issuance to bootstrap liquidity.

## Likely questions

**Aren't these securities?**
In most places, yes, when sold to retail. We start with professional and crypto-native participants. Retail comes
through a licensed distribution partner, with per-note allowlists, KYC and legal review per market. The testnet
product is not cleared for retail. `[[LEGAL]]`

**Why these chains?**
That's where the tokenized stocks are: Robinhood Chain, Base, BNB Chain and Solana. A note runs on one of the three
EVM chains, where its schedule, holders, payments, escrow and default rule live in one engine. When the collateral is
on the note's own chain, a note on TSLA can hold the stock token and deliver it below the barrier with nothing moving
between chains.

**Can collateral come from another chain?**
Yes, on testnet. The collateral never moves: it is locked in a vault on its own chain, a receipt is credited on the
note's chain over Chainlink CCIP, and it is released where it is locked when the note pays it out
([CROSS-CHAIN.md](CROSS-CHAIN.md)). Vaults pair the three EVM testnets with each other, and Solana devnet with Base
Sepolia ([SOLANA.md](SOLANA.md)). On 6 Dec 2026 a Base Sepolia note was backed by TSLAx locked on Solana, and the
issuer's collateral came back to its Solana wallet when the note ended.

**Can someone invest from another chain?**
From Solana, on testnet: a Solana wallet pays USDC there and a hub on Base holds its units
([HUB-AND-SPOKES.md](HUB-AND-SPOKES.md)). The first live subscription was confirmed on 6 Dec 2026, about 47 minutes
after payment, and the issuer received what Solana raised on Solana. A cash payout claimed on Solana has not been
shown live yet. Collateral owed after a default is paid in kind at the claim, to an address the holder chooses: built
and rehearsed on a fork, not live yet.

**Why trust the price?**
155 USD prices in a generated catalogue ([UNDERLYINGS.md](UNDERLYINGS.md)). Stocks come from Robinhood Chain's own
Chainlink feeds; crypto, FX and metals from Ethereum mainnet, plus Arbitrum One for what Ethereum lacks. Binance's
stock tokens have no Chainlink feed: Atlas sets the price and CoinMarketCap has to agree before it is written, or the
check waits ([ATLAS-CMC.md](ATLAS-CMC.md)). CRE has no EVM read for Robinhood Chain yet, so it reads those feeds with an HTTP JSON-RPC call:
every node asks the RPC itself and the DON must agree on the decoded readings. That adds trust in the RPC endpoint,
which a direct EVM read would not need; we switch when CRE supports the chain. The engine accepts reports only from
the forwarder and bounds-checks every value. Each report shows whether CRE or our fallback keeper wrote it.

**Is CRE really running?**
Yes, through Chainlink's simulator with `--broadcast`, writing real testnet transactions on Robinhood Chain, Base
Sepolia and BNB Chain (strike, observations, collateral checks). Production needs CRE deploy access to the DON. That and the audit gate
mainnet.

**What if the issuer defaults?**
The collateral is in the note's escrow and priced at every observation. A shortfall opens a margin call. A missed
payment, after a grace period of up to seven days, sends the collateral to holders pro rata, up to what they are
owed; the rest goes back to the issuer. Holders are only as safe as the collateral ratio the issuer sets, and the
app shows it on every note.

**How do investors get paid?**
They claim. Payments accrue in the note and one claim collects all of them, with a receipt id anyone can recompute
from the logs. The investor pays their own gas. An issuer can opt a note in to push payments to every wallet and
pay that gas instead.

**Why ERC-20 units?**
Wallets show them, explorers index them and DeFi can integrate them. Transfers are verified-only: the receiver
needs a current email attestation. Payout cost doesn't grow with the number of holders.

**How do you make money?**
50 bps of notional sold at book close, taken from the subscription proceeds. A servicing fee of 25 bps a year on
outstanding notional, charged each payment period pro rata, minimum USD 50 per period. A USD 1M 12-month note
earns USD 7,500. Our own bootstrap issuance pays no platform fee. The servicing fee maps to the servicing-fee step
the templates already have; the issuance fee step is not built yet.

**Where does the first supply come from?**
From us. Part of the pre-seed funds in-house issuance, so the marketplace has notes to buy on day one. External
issuers follow.

**How is this different from options vaults or RWA platforms?**
Options vaults run rolling strategies with variable outcomes. A note has a fixed term sheet and schedule agreed
upfront. RWA platforms mostly tokenize existing off-chain assets. Here the note is created and serviced on-chain,
with collateral enforcement, and Chainlink CRE reading the prices and running each payment step. We don't name competitors without data.

**Is the contract audited?**
Not yet. The audit is the first use of the pre-seed.

**Who is the team?**
Kwang, solo founder. Involved in the MAS Project Guardian tokenized structured note pilot at Marketnode. The
earlier Solana build of this engine won Best Use of Chainlink CRE at the TOKEN2049 Origins hackathon; the BNB Chain
build finished in the top 5 at BNB Hack Bangkok 2026 and won a prize in its CoinMarketCap × Atlas track.

**Why mention Canton?**
Kwang runs a Canton Network validator, from the Canton accelerator. Our workflow engine already compiles notes to Daml
for Canton. That is a later path to institutional take-up, not part of this product today.

## Placeholders to fill

`[[LEGAL]]`.
