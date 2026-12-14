# One note, any chain: home and spokes

**Status: design approved 2026-12-03. Live on testnets: the v3 gateway, the Solana vault (collateral), the hub on Base
Sepolia (the version with in-kind claims since 2026-12-08), and Solana as the first spoke with USDC over CCIP as its
route. Run live end to end: a subscription from Solana, the issuer's proceeds on Solana, a cash claim paid on Solana
after a redemption (2026-12-09) and a claim paid in the collateral after a default (2026-12-08); the record is in
[STATUS.md](STATUS.md). The desk for EVM spokes (`SpokeDesk.sol`) and notes.markets' own conversion route (`FloatRoute.sol`) are live for all
six pairs of the three EVM chains since 2026-12-11: each chain has its own hub, a desk for each other chain's notes and one
float, and a note has been bought, confirmed and paid on every pair.** Extends [CROSS-CHAIN.md](CROSS-CHAIN.md) (collateral on
another chain, live) to subscriptions and payments. [SOLANA.md](SOLANA.md) is the Solana spoke.

## The model

- **The issuer picks the home chain.** The note's engine, terms, schedule and state live there, as today. The keeper
  writes prices there. A note that can end in stock delivers it there.
- **The issuer opens the note to other chains.** Each one it opens is a **spoke**: one more place investors can
  subscribe and claim. Opening a chain is the issuer's choice, never automatic.
- **Everyone pays on their own chain, once.** An investor subscribes in their chain's currency. The issuer funds
  every coupon and the redemption at home, in the home currency, as today.
- **Conversion happens at the claim, and the claimer pays for it.** There are two claims:
  - **Claim investment** (issuer). The proceeds wait on the chain where each investor paid. The issuer claims them
    there at no extra cost, or has them moved and swapped to another chain and currency and pays that fee.
  - **Claim payment** (investor). Coupons and the redemption are owed at home in the home currency. An investor
    claims them at home at no extra cost, or on their own chain in its currency and pays the fee for the movement
    and the swap.

Example: a note issued on Robinhood Chain and opened to BNB Chain. The issuer funds each coupon in USDG. A BNB
investor who subscribed in USDT claims the coupon in USDT on BNB; the claim shows the amount after the conversion
fee before they sign. The issuer claims the BNB proceeds as USDT on BNB, or as USDG at home less the fee.

```
   Spoke: BNB Chain                          Home: Robinhood Chain
 ┌──────────────────────────┐  SUBSCRIBED   ┌────────────────────────────────────┐
 │ takes USDT for the note   │ ────────────► │ engine: terms, state, all units    │
 │ holds proceeds for issuer │               │ issuer funds payments in USDG      │
 │ records units per holder  │ ◄──────────── │ hub: holds what spoke holders are  │
 │                           │  CONFIRMED    │ owed until they claim              │
 │ claim payment ──────────► │  CLAIM        │                                    │
 │ ◄── USDT, less the fee    │ ◄═══ conversion route ═══ USDG                     │
 │ vault: collateral         │               │                                    │
 └──────────────────────────┘               └────────────────────────────────────┘
```

## A spoke's jobs

| Job | What it does | State today |
|---|---|---|
| Vault | Locks collateral; the note holds receipts at home; releases on the home chain's word | Live on Robinhood Chain, Base, BNB (`RemoteVault`) |
| Subscription desk | Takes the chain's cash for a note and holds it for the issuer, reserves the units with home, records them for the investor | Live on Solana (`notes_access`); live on all six EVM pairs (`SpokeDesk.sol`, 2026-12-11) |
| Claim desk | Sends a holder's claim to home; the route pays the holder's wallet. Pays the issuer's proceeds where the issuer asks | The same |

At home, a **hub** next to the engine holds the units sold on spokes, collects what they are owed at each payment,
and pays a claim out through the conversion route (or directly to a home address).

## The conversion route

Chainlink CCIP carries our messages on every lane, but it carries almost no stablecoins between our chains. Checked
2026-12-03 in the CCIP directory:

| Pair | Token lane |
|---|---|
| Base USDC ↔ Solana USDC | Yes (testnet and mainnet) |
| Robinhood Chain USDG ↔ anything | None |
| BNB Chain USDT ↔ anything | None |

So a claim across chains needs a provider that takes one currency on one chain and pays another on another: a
bridge-and-swap service or a market maker. It sits behind one interface (`quote`, `convert`), so providers can be
added per pair. The provider sets the rate and the fee; the claimer sees both before signing; notes.markets adds
nothing to it.

- **A claim at home always works.** With no route for a pair, or a quote the claimer refuses, they claim at home
  in the home currency (investor) or on the spoke in its currency (issuer). The issuer's duty never depends on a
  route existing.
- **The claimer also pays the messages**: the CCIP fee for the claim and its answer, in their chain's gas token.
- **The first provider is notes.markets' own float** (decided 2026-12-10), on testnets and for now: `FloatRoute.sol`,
  one per chain, holding that chain's stablecoin. A claim pays the home cash into the home float and sends a CCIP
  message; the float on the holder's chain pays them in its stablecoin, 1:1 less the lane's fee (flat plus basis
  points). No token crosses a chain. Amounts travel in 18 decimals (USDT on BNB Chain has 18, USDC and USDG 6). A
  payout the float cannot cover is recorded as owed and paid by `settle` once it is topped up; the owner cannot
  withdraw what is owed, and can close a lane to new conversions. Whoever runs it funds the floats, moves them back
  between chains off-chain, and carries the risk of a stablecoin losing its peg while it sits there. Tests:
  `test/FloatRoute.t.sol`, and `test/SpokeDesk.t.sol`, which sells 29 reference notes on an EVM spoke through the real
  gateway and hub and pays 28 of them there through the float (the other owes less than the fee).

## Rules

- **A unit is owed the home currency.** One unit, one dollar of home cash. A spoke sells units 1:1 in its own
  currency: the issuer accepts that currency at par when it opens the chain, and bears the difference if it
  converts the proceeds. An investor claiming in another currency gets the route's rate, so they carry the rate
  between the two stablecoins at each claim.
- **One book.** Home counts units sold on every chain. A spoke reserves units with home before it confirms a
  subscription, so the note cannot oversell. A subscription that arrives after the book is closed or full is
  refunded on its own chain.
- **Payments work as today.** The issuer funds once, at home. Pay-by window, grace period and default do not depend
  on any spoke.
- **Claims are slower across chains.** A claim on a spoke is a message to home and a conversion back: allow about
  half an hour. Unclaimed amounts simply wait in the hub.
- **One collateral pool** covers every holder pro rata, wherever they hold.
- **Cash-settled notes only** can be opened to other chains at first. Stock delivery stays for home holders.
- **Verification** is per wallet, on every chain, as today; for Solana the attestation is signed for a Solana key.
- **Units on a spoke** do not transfer at first. Transfers need the verified-only rule on each chain.

## What changes in the engine

**Nothing (changed 2026-12-03).** The first plan was a subscription path in the engine only the hub could use.
The hub is built without it:

- The hub (`NoteHub.sol`) subscribes like any investor, with home cash its **sponsor** lends it: the **float**.
  The sponsor is whoever holds a role in the note and opens it to other chains, normally the issuer.
- A subscription pays the issuer at once. So an issuer that sponsors its own note has the float back the moment it
  is used: it withdraws it from the note and lends it again (its bot can do this). The float needed is the size
  of the largest burst of spoke subscriptions, not of the raise.
- What the spoke really raised waits on the spoke, in its currency, for the sponsor: "claim investment" pays it to
  an address the sponsor names there. Converting it elsewhere is the sponsor's own step from there.
- A spoke subscription with no float at home waits until the sponsor adds some (anyone can retry it), and is
  refused and refunded on the spoke once the spoke's book has closed.
- The engine checks the hub as it checks any investor: the hub's address needs the email attestation where the
  engine requires one. Spoke holders are verified on their own chain.

The cost of this choice: the issuer must hold some home cash to open a spoke, and its books show the hub as one
holder. The gain: no change to audited-scope code, and the hub can be replaced without touching a note.

Built, tested and deployed on Base Sepolia (2026-12-04): `NoteHub.sol`, `HubMessages.sol`, `IConversionRoute.sol` and `CcipTokenRoute.sol`
(USDC over CCIP, a flat fee) in `packages/evm-engine/src/crosschain/v3`; `test/NoteHub.t.sol` runs 29 of the 30
product fixtures with the first investor replaced by two holders on a spoke, and their claims add up to that
investor's reference payoff. On Solana: the `notes_access` program ([SOLANA.md](SOLANA.md), part 2).

## Payouts in kind: decided at the claim

Payment is on a claim basis: nothing is sent to a holder on a spoke until they claim, and where it goes is chosen
then, in the app (decided 2026-12-06). Cash is paid on the holder's chain through the route, or to a home address.
A token that is not cash (collateral after a default, a delivered token) is paid in kind:

- **A token of the home chain** goes to a home-chain address the holder names.
- **Collateral locked on another chain** never leaves that chain. Its receipt burns the moment it leaves the
  engine, and the vault pays whoever it left to, so the hub does not withdraw receipts for everyone: it counts them
  where they are (`heldInKind`) and, at each claim, withdraws that holder's share with the release addressed to
  them. With no address in the claim that is the holder's own address, which works when the collateral is on their
  chain (TSLAx locked on Solana, claimed from Solana: it arrives in the same wallet). Otherwise the claim names an
  address on the collateral's chain. A claim that cannot be released (an address that chain cannot pay) stays owed.
- **Nobody pushes to the hub.** The issuer bot leaves the hub out of every push. The engine's push is open to
  anyone, though: receipts pushed to the hub are released to the hub's own address (parked, for Solana) and are
  lost to its holders, and cash pushed to it is not shared out. Before mainnet the gateway should let an account
  refuse releases it did not ask for, and the hub should count pushed cash.

Found on the first live run (Base Sepolia note 1, 2026-12-06): the note defaulted, the bot pushed the hub's share
of the TSLAx receipts like any holder's, and it parked at the gateway under the hub's address.

## What is not designed yet

- **Selling collateral for cash at the claim.** A default pays holders the collateral itself (below); a holder who
  wants cash sells it themselves.
- **A refund with no answer at all.** A subscription's money waits on the spoke for the hub's answer. After an
  hour without one, anyone can send CANCEL from the spoke (`SpokeDesk.cancel`, `notes_access::cancel`): the hub
  refuses the subscription unless its units are already issued, also one it never received, and sends its answer,
  again if it was sent before. That answer refunds the investor or records the units. The spoke never refunds by
  itself: only the hub knows whether the units exist, and a refund for issued units would be paid by the sponsor.
  So a refund still needs the note's chain and CCIP to answer; if neither ever does, the money stays on the spoke.
- **The platform fee** is taken from proceeds; with proceeds on several chains it is taken on each.
- **Fixed costs of small claims.** A conversion has a minimum cost; a small coupon may not be worth claiming alone.
  Claims add up, so a holder can wait and claim several payments at once.

## Order of work

1. **Collateral from any chain**: done for three chains; add Solana ([SOLANA.md](SOLANA.md), steps 1–5). The new
   gateway version is written for every spoke job from the start: 32-byte remotes, typed messages for SUBSCRIBED,
   CONFIRMED and CLAIM next to LOCK and RELEASE.
2. **Hub**, with tests: done, without an engine change (above).
3. **Subscription and claim desks on EVM spokes**, cash-settled notes, with the stand-in conversion route. First
   live run: a Robinhood Chain note opened to BNB Chain, funded in USDG, claimed in a USDT stand-in.
4. **The same desks on Solana**: done, and run live (a Base note opened to Solana over the real USDC lane).
5. **A real conversion provider**, and the default path.

No note without a home chain: shared state across chains with 20-minute messages is where this would break.
