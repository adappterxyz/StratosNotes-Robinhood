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
  `declare_id!` and in the gateway's configuration. The same goes for `notes_access` (investing from Solana,
  docs/SOLANA.md part 2: built and tested, not deployed).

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
