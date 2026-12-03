# Solana: investing from Solana, and xStocks as collateral

**Status: design approved 2026-12-03. Built so far (collateral only):**

| Step | State |
|---|---|
| 1 Gateway v3 | Done. On Base Sepolia, [deployments/solana/devnet.json](../deployments/solana/devnet.json) |
| 2 `notes_vault` program | Done. On Solana devnet; lock and release run both ways through Chainlink's router ([solana/README.md](../solana/README.md)) |
| 3 Core and keeper | Mostly done. `TSLAx` is a collateral key locked on `solana-devnet` for Base Sepolia notes (receipt `TSLAx.sol`); both keepers read the mint's multiplier over Solana JSON-RPC and value it as share price x multiplier / Robinhood's multiplier. Not done: the CoinMarketCap second source, the keeper's vault check and `settle`, the v3 gateway in the keeper's flush list and in the served config |
| 4 App | Not started (Solana wallet, lock and settle) |
| 5 Live run | Run on a fork of Base Sepolia with the real receipts: `bash scripts/e2e-solana-collateral.sh`. A run on the live testnet needs test USDC on Base Sepolia for the demo wallets (faucet.circle.com) |
| 6, 7 Investing from Solana | Not started |

Facts checked 2026-12-03.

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

**Changed 2026-12-03:** Solana is a spoke of the home-and-spokes model ([HUB-AND-SPOKES.md](HUB-AND-SPOKES.md)).
Everyone pays on their own chain; conversion happens at the claim and the claimer pays for it.

- **Subscribe.** The investor pays USDC to the `notes_access` program on Solana. The program reserves the units
  with the home chain by message, then records them for the investor (a Token-2022 mint per note, non-transferable
  at first). The USDC waits there for the issuer.
- **Claim investment.** The issuer claims that USDC on Solana, or has it converted to the home currency at home
  and pays the fee.
- **Claim payment.** Coupons and the redemption are funded by the issuer at home, as today. The investor claims
  from Solana: the home hub pays out through the conversion route and USDC arrives on Solana, less the fee. Or
  they claim at home to an EVM address at no extra cost.
- **Route.** For a Base note the route is real today: USDC moves between Base and Solana over CCIP. For Robinhood
  Chain (USDG) and BNB Chain notes it needs a conversion provider.
- **Verification.** The email attestation is signed for a Solana public key (Ed25519) and checked at subscribe.

Limits: cash-settled notes only; about 15 to 25 minutes per message, so units are confirmed about half an hour
after paying and a claim takes about as long; the default path is not designed yet.

## Build plan

| Step | What | Size |
|---|---|---|
| 1 | Gateway v3 (32-byte remotes, Solana extra args, message types for all three spoke jobs), Foundry tests with a mock router | 4–5 days |
| 2 | `notes_vault` program: lock, receive, inbox, settle; Anchor tests; xStock stand-ins on devnet (Token-2022 with scaled UI amount) and a faucet | 5–6 days |
| 3 | Core and keeper: `solana-devnet` as an asset chain, `TSLAx…` keys, multiplier and vault reads over HTTP, CoinMarketCap ids | 3 days |
| 4 | App: Solana wallet for locking and settling, collateral step offers "Held on Solana", oracle sources list the xStock sources | 3–4 days |
| 5 | Live run: Base Sepolia note backed by a TSLAx stand-in on devnet, to redemption and to a default | 2 days |
| 6 | Hub on the home chain and `notes_access` on Solana: reserve, subscribe, claim investment, claim payment; verifier for Solana keys. After the EVM spokes ([HUB-AND-SPOKES.md](HUB-AND-SPOKES.md), step 2) | 8–10 days |
| 7 | App: subscribe, portfolio and claim from a Solana wallet; live run on Base Sepolia | 4–5 days |

Part 1 (steps 1–5) is about three weeks and stands alone. Part 2 (steps 6–7) is about two and a half more and
reuses the gateway work. Both programs need their own audit before mainnet.

## Decisions needed

1. **Order.** Recommended: collateral first (steps 1–5). It follows a pattern already live three times, and it is
   the part that brings supply.
2. **Which home chains get Solana collateral first.** Recommended: Base Sepolia only for the first live run, then
   Robinhood Chain and BNB (the lanes exist for all three).
3. **Collateral on a default for holders on another chain**: an address on the collateral's chain, or a sale rule. Needed before spokes carry investors on mainnet.
4. **Data Streams access** for xStock prices: ask Chainlink now, in parallel. The design does not depend on it.
5. **The old Solana engine** (`stratosnotes/solana/programs/flow_engine`) is not reused: notes are not issued on
   Solana in this design.
