# Solana: investing from Solana, and xStocks as collateral

**Status: design, nothing built. For approval before any program is written.** Checked 2026-12-03.

Two additions, both keeping the rule in [CROSS-CHAIN.md](CROSS-CHAIN.md): a note has one home chain (its
FlowEngine on Robinhood Chain, Base or BNB Chain), and Chainlink CCIP carries messages to the other chain.

1. **Collateral from Solana.** An issuer locks xStocks (TSLAx, NVDAx…) in a vault program on Solana; the note
   holds receipts (`TSLAx.sol`) on its home chain. Same pattern as the Robinhood, Base and BNB vaults.
2. **Investing from Solana.** An investor pays USDC from a Solana wallet, holds the note as a token on Solana, and
   is paid there. No EVM wallet.

## What was checked

| Fact | Result | Source |
|---|---|---|
| CCIP lanes, Solana devnet ↔ our testnets | Live both ways for Robinhood Chain testnet, Base Sepolia and BNB testnet (CCIP 1.6.0). Solana devnet selector `16423721717087811551`, router `Ccip842g…oE9C` | CCIP directory API, testnet |
| CCIP lanes, Solana ↔ mainnets | Live both ways for Robinhood Chain, Base and BNB Chain (1.6.0) | CCIP directory API, mainnet |
| USDC over CCIP to Solana | Testnet: Base Sepolia only. Not on the Robinhood or BNB lanes (mainnet: neither carries USDC; Robinhood carries only USDUC) | same |
| Message limits | Solana → EVM: 400 bytes of data, 3,000,000 gas. EVM → Solana: 1,280 bytes including the account list, 400,000 compute units, one token per message. Out-of-order execution must be on, both ways | CCIP service limits (SVM) |
| TSLAx on Solana | Mint `XsDoVfqe…HzoB`, Token-2022, 8 decimals. Extensions: scaled UI amount (multiplier 1, with a scheduled new multiplier and its effective time), pausable, permanent delegate, freeze authority, default account state | read from the mint on Solana mainnet |
| Chainlink prices for xStocks | Data Streams only (pull, needs credentials): share prices, and per xStock a total-return multiplier and a proof-of-reserves stream. No push feed on Solana (its directory lists 14 feeds, no equities) | Chainlink feed directory |
| CRE on Solana | Writes only (reports to a Solana program through the Keystone forwarder, devnet and mainnet). No Solana read or log trigger yet | CRE docs |

Not checked: xStocks on devnet (assume none: we deploy stand-ins, as for Base and BNB); whether our Data Streams
access can be obtained; the maximum account count of an EVM → Solana message.

## Part 1: xStocks as collateral

```
 Solana                                             Home chain (Robinhood Chain, Base or BNB)
 ┌──────────────────────────────┐   LOCK (CCIP)     ┌───────────────────────────────────────┐
 │ notes_vault program          │ ────────────────► │ HomeGateway ─mints─► TSLAx.sol receipt │
 │  holds TSLAx in a PDA account│                   │        note escrow counts the receipt  │
 │  inbox of releases           │ ◄──────────────── │ burns receipt, queues RELEASE          │
 └──────────────────────────────┘   RELEASE (CCIP)  └───────────────────────────────────────┘
```

- **Vault program** (Anchor, one per home chain, like `RemoteVault`): `lock(mint, amount, home_account)` moves the
  tokens into the vault's token account and sends a LOCK message with `ccip_send`; `ccip_receive` accepts RELEASE
  only from the off-ramp's signer for the registered home gateway and chain.
- **Releases are an inbox, not a transfer.** A CCIP message to Solana must name every account it touches, and the
  gateway on the EVM side cannot derive Solana token accounts. So `ccip_receive` only writes the release
  (recipient, mint, amount, id) to the vault's inbox account; a second instruction, `settle(id)`, that anyone can
  call pays it out. The keeper calls it; the recipient can too.
- **Who is paid on Solana.** On EVM vaults the release goes to the same address on the other chain. A Solana
  address is different, so an account registers its Solana address on the gateway (`setReleaseAddress` exists
  today; it takes 32 bytes after this change). A release to an account with none registered waits in the gateway
  queue until one is set.
- **Gateway change.** `HomeGateway` stores the remote vault and remote token as 20-byte `address`. Both become
  `bytes32`, and the send path builds Solana extra args (compute units, account list, out-of-order on) for a
  Solana remote. This is a new gateway version: deploy new gateways for Solana pairs, leave the live ones alone.
- **Token-2022.** Amounts are raw units everywhere; the multiplier is only for valuation. The vault refuses a mint
  with a transfer fee or a transfer hook program set. The issuer of xStocks can pause, freeze and seize; the note
  page says so, as it does for other stock tokens.

### Valuation

Same method as bStocks ([CORPORATE-ACTIONS.md](CORPORATE-ACTIONS.md)): **xStock value = share price × the mint's
multiplier**.

- Share price: the Chainlink stock feed the keeper already reads (Robinhood's token feed ÷ Robinhood's multiplier).
- Multiplier: read from the mint's scaled UI amount config over Solana JSON-RPC, through CRE's HTTP capability (the
  route already used for Robinhood mainnet feeds). The config publishes a new multiplier and its effective time in
  advance, so the keeper holds observations around the change instead of guessing.
- Second source: CoinMarketCap's price of the xStock, same tolerance rule as for bStocks (3% open, 2% closed).
- Vault check: the keeper reads the vault's token balances over the same HTTP route each run.
- Later: Chainlink Data Streams for the xStock itself, once we have access. It replaces the two-step price.

Default haircut 60%, as for other stock tokens. Keys `TSLAx`, `NVDAx`… are their own collateral symbols, never
`TSLA` (which would price them as Robinhood's token).

## Part 2: investing from Solana

Chosen model: pay on Solana, hold on Solana.

```
 Solana                                              Home chain: Base
 ┌───────────────────────────────┐  USDC + SUBSCRIBE  ┌────────────────────────────────────────┐
 │ notes_access program          │ ─────────────────► │ SolanaAccess: subscribes, keeps units   │
 │  mints note units (Token-2022)│ ◄───────────────── │ MINT n units to investor                │
 │  pays coupons and redemption  │ ◄───────────────── │ USDC + PAYMENT (per coupon, redemption) │
 └───────────────────────────────┘                    └────────────────────────────────────────┘
```

- **Subscribe.** The investor sends USDC and a SUBSCRIBE message in one CCIP transfer. `SolanaAccess` on the home
  chain subscribes to the note and holds the ERC-20 units itself. It then tells the Solana program to mint the same
  number of units to the investor. If the book is closed or full, the USDC goes back the same way.
- **Units on Solana** are a Token-2022 mint per note, non-transferable at first. Units on the home chain move only
  between verified wallets; on Solana that needs a transfer hook checking the same attestation, which is a later
  step.
- **Payments.** When a coupon or the redemption is paid, `SolanaAccess` claims its share on the home chain and
  sends USDC with a PAYMENT message. The Solana program adds it to a per-unit total and each holder claims their
  part, as on the home chain.
- **Verification.** The email attestation is bound to an EVM address today. The verifier signs the same statement
  for a Solana public key (Ed25519), checked by the Solana program at subscribe.

### Limits to accept

- **Base notes first.** USDC crosses to Solana only on the Base lane. A Robinhood Chain note is in USDG and a BNB
  note in nmUSD (USD1 on mainnet); neither token has a lane to Solana on testnet. Those two homes wait for a token
  lane, or need a party that swaps on both sides, which we should not build now.
- **Cash-settled notes only** for Solana holders. A note that can end in stock delivery cannot deliver the stock to
  Solana, so the wizard offers Solana access only on cash-settled terms.
- **Default.** If the collateral is paid out to holders, the Solana share is collateral, not USDC. `SolanaAccess`
  receives it on the home chain. First version: holders name an EVM address to receive it, or it is sold for USDC by
  a rule we still have to write. Open question below.
- **Delay.** Each CCIP step takes about 15 to 25 minutes on testnet. Subscribing from Solana is two steps (pay,
  then mint), so about half an hour before units arrive. A book must stay open that long after the last Solana
  subscription it will accept.
- **Fees.** The investor pays the CCIP fee in SOL on subscribe. Mint and payment messages are paid from a fee pool
  on the home chain, as releases are today.

## Build plan

| Step | What | Size |
|---|---|---|
| 1 | Gateway v3 (32-byte remotes, Solana extra args), Foundry tests with a mock router | 3–4 days |
| 2 | `notes_vault` program: lock, receive, inbox, settle; Anchor tests; xStock stand-ins on devnet (Token-2022 with scaled UI amount) and a faucet | 5–6 days |
| 3 | Core and keeper: `solana-devnet` as an asset chain, `TSLAx…` keys, multiplier and vault reads over HTTP, CoinMarketCap ids | 3 days |
| 4 | App: Solana wallet for locking and settling, collateral step offers "Held on Solana", oracle sources list the xStock sources | 3–4 days |
| 5 | Live run: Base Sepolia note backed by a TSLAx stand-in on devnet, to redemption and to a default | 2 days |
| 6 | `SolanaAccess` (EVM) and `notes_access` (Solana): subscribe, mint, payments, claim; verifier for Solana keys | 8–10 days |
| 7 | App: subscribe, portfolio and claim from a Solana wallet; live run on Base Sepolia | 4–5 days |

Part 1 (steps 1–5) is about three weeks and stands alone. Part 2 (steps 6–7) is about two and a half more and
reuses the gateway work. Both programs need their own audit before mainnet.

## Decisions needed

1. **Order.** Recommended: collateral first (steps 1–5). It follows a pattern already live three times, and it is
   the part that brings supply.
2. **Which home chains get Solana collateral first.** Recommended: Base Sepolia only for the first live run, then
   Robinhood Chain and BNB (the lanes exist for all three).
3. **Collateral on a default for Solana holders**: named EVM address, or a sale rule. Needs your call before step 6.
4. **Data Streams access** for xStock prices: ask Chainlink now, in parallel. The design does not depend on it.
5. **The old Solana engine** (`stratosnotes/solana/programs/flow_engine`) is not reused: notes are not issued on
   Solana in this design.
