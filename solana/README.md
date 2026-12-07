# Solana programs

`notes_vault`: collateral locked on Solana for a note on its home chain, over Chainlink CCIP. The Solana side of
`HomeGatewayV3` (packages/evm-engine/src/crosschain/v3). Design: [docs/SOLANA.md](../docs/SOLANA.md).

`mock_ccip`: test only, a stand-in for the CCIP router and off-ramp.

Status: deployed on Solana devnet and wired to a `HomeGatewayV3` on Base Sepolia (addresses and transactions in
[deployments/solana/devnet.json](../deployments/solana/devnet.json)). The app locks into it and the keeper checks it;
`scripts/settler.ts` pays out the releases that arrive (pm2: `sn-rh-solana-settler`, ops/ecosystem.config.cjs).

```bash
cargo build-sbf                      # programs to target/deploy/*.so
cargo test                           # unit tests, and tests/ in litesvm (needs the .so files)
```

- The Anchor CLI is not needed to build or test. An IDL for the app will need `anchor build` (0.31.1).
- If the test build cannot find OpenSSL: `OPENSSL_LIB_DIR=/usr/lib/x86_64-linux-gnu OPENSSL_INCLUDE_DIR=/usr/include`.
- Program ids come from `target/deploy/*-keypair.json` (not in git). Keep the vault's keypair: its id is in
  `declare_id!` and in the gateway's configuration. The same goes for `notes_access` (below).

## notes_access: investing from Solana

`notes_access` takes the cluster's USDC for a note on its home chain, keeps it until the hub (`NoteHub.sol`) confirms
the units, records each wallet's position, and carries claims to the hub. Design: docs/SOLANA.md part 2.

Status: deployed on devnet and wired to the hub's own `HomeGatewayV3` on Base Sepolia (`access` in
[deployments/solana/devnet.json](../deployments/solana/devnet.json)). The cash is Circle's devnet USDC, the token
Chainlink CCIP carries to and from Base Sepolia. No verifier is set: any wallet may subscribe.

```bash
cargo build-sbf --arch v3 --tools-version v1.54 --manifest-path programs/notes_access/Cargo.toml --sbf-out-dir target/deploy-v3
npx tsx scripts/deploy-program.ts target/deploy-v3/notes_access.so <access-keypair.json>
bash ../scripts/deploy-hub.sh                  # the hub, its gateway and the USDC route on the home chain
npx tsx scripts/access.ts init <hub gateway>   # router, home chain, gateway, cash mint (fixed from here on)
npx tsx scripts/access.ts state                # settings, and every note offered here
npx tsx scripts/access.ts inbox                # hub messages received
npx tsx scripts/access.ts apply [--loop]       # apply them: a note opened, units or a refund, proceeds
npx tsx scripts/access.ts subscribe <pid> <units>
npx tsx scripts/access.ts claim <pid> 1 [0x home address]
```

- Use the keypair whose address is in `declare_id!` (kept in `.keys/solana/`): `cargo build-sbf` with a new
  `--sbf-out-dir` writes a fresh keypair there, which is not the program's.
- The gateway's `setRemoteSvm` takes the same four values as for the vault, from `access.ts addresses`.
- A message home carries a gas limit (`HOME_GAS`, 1,500,000): a subscription costs the gateway about 775,000
  on the live engine (`scripts/e2e-hub.sh` prints it; `test_gasOfASubscriptionFromASpoke` bounds it). `set-home`
  changes it.
- The sponsor's side (sponsor a note, open it here, lend the float, claim proceeds): `scripts/hub.ts` at the repo
  root; the issuer bot sends the hub's answers and lends the float again (`scripts/hub-duties.ts`).
- pm2: `sn-rh-solana-access` runs `access.ts apply --loop` (ops/ecosystem.config.cjs).

## What the gateway must be configured with

`HomeGatewayV3.setRemoteSvm(selector, program, sender, computeUnits, accounts, writableBitmap)`:

| Argument | Value |
|---|---|
| `program` | the vault's program id |
| `sender` | the vault's sender address: PDA `["ccip_sender"]` (messages come from it, not from the program id) |
| `accounts` | PDA `["state"]`, then PDA `["inbox"]` |
| `writableBitmap` | `2` (the inbox) |

A release is written to the inbox by `ccip_receive`; `settle(index)` pays it out and can be called by anyone.

## Deploying and operating (devnet)

```bash
npm install
cargo build-sbf --arch v3 --tools-version v1.54 --manifest-path programs/notes_vault/Cargo.toml --sbf-out-dir target/deploy-v3
npx tsx scripts/deploy-program.ts target/deploy-v3/notes_vault.so <vault-keypair.json>   # resumes if interrupted
npx tsx scripts/vault.ts addresses             # the values for HomeGatewayV3.setRemoteSvm
npx tsx scripts/vault.ts init <gateway>        # home chain: Base Sepolia
npx tsx scripts/vault.ts mint TSLAx            # a Token-2022 test copy, allowed in the vault, 100 minted to you
npx tsx scripts/vault.ts give <mint> <wallet> 10   # test tokens for someone trying the app
npx tsx scripts/faucet.ts                           # the public faucet: mints to any wallet that asks on-chain (docs/SOLANA.md)
npx tsx scripts/vault.ts lock <mint> <amount> <evm beneficiary>
npx tsx scripts/vault.ts inbox                 # releases received from the gateway
npx tsx scripts/vault.ts settle <index>        # pay one out
npx tsx scripts/settler.ts [--once]            # pay out every release waiting, in a loop
```

- Devnet accepts only SBPF v3 programs now (SIMD-0500), hence `--arch v3`. The tests in `tests/` load the default
  build from `target/deploy`.
- `deploy-program.ts` uses the upgradeable loader directly, for a `solana` CLI too old to read a v3 file. A CLI
  that can (4.x) does the same with `solana program deploy`.
- The payer is `~/.config/solana/id.json` unless `SOLANA_KEY` is set; the RPC is devnet unless `SOLANA_RPC` is set. The public
  devnet RPC rate-limits uploads: `BATCH=5` is slow and safe.
