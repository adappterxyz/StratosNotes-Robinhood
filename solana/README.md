# Solana programs

`notes_vault`: collateral locked on Solana for a note on its home chain, over Chainlink CCIP. The Solana side of
`HomeGatewayV3` (packages/evm-engine/src/crosschain/v3). Design: [docs/SOLANA.md](../docs/SOLANA.md).

`mock_ccip`: test only, a stand-in for the CCIP router and off-ramp.

Status: built and tested locally against the stand-in. Not deployed; not yet run against the real router.

```bash
cargo build-sbf                      # programs to target/deploy/*.so
cargo test                           # unit tests, and tests/ in litesvm (needs the .so files)
```

- The Anchor CLI is not needed to build or test. An IDL for the app will need `anchor build` (0.31.1).
- If the test build cannot find OpenSSL: `OPENSSL_LIB_DIR=/usr/lib/x86_64-linux-gnu OPENSSL_INCLUDE_DIR=/usr/include`.
- Program ids come from `target/deploy/*-keypair.json` (not in git). Keep the vault's keypair: its id is in
  `declare_id!` and in the gateway's configuration.

## What the gateway must be configured with

`HomeGatewayV3.setRemoteSvm(selector, program, sender, computeUnits, accounts, writableBitmap)`:

| Argument | Value |
|---|---|
| `program` | the vault's program id |
| `sender` | the vault's sender address: PDA `["ccip_sender"]` (messages come from it, not from the program id) |
| `accounts` | PDA `["state"]`, then PDA `["inbox"]` |
| `writableBitmap` | `2` (the inbox) |

A release is written to the inbox by `ccip_receive`; `settle(index)` pays it out and can be called by anyone.
