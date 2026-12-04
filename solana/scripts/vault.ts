/**
 * Drive notes_vault on devnet against the real CCIP router.
 *   npx tsx scripts/vault.ts addresses                 what HomeGatewayV3.setRemoteSvm needs, as bytes32
 *   npx tsx scripts/vault.ts init <gateway 0x..>       initialize (router, home chain, gateway)
 *   npx tsx scripts/vault.ts mint [symbol]             create a test xStock stand-in, allow it, mint 100 to the payer
 *   npx tsx scripts/vault.ts give <mint> <wallet> [n]  mint n (default 10) of a stand-in to someone's Solana wallet
 *   npx tsx scripts/vault.ts lock <mint> <amount> <beneficiary 0x..>
 *   npx tsx scripts/vault.ts inbox
 *   npx tsx scripts/vault.ts settle <index>
 * HOME_SELECTOR defaults to Base Sepolia.
 */
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ExtensionType,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMintInstruction,
  createInitializeScaledUiAmountConfigInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  getMintLen,
} from '@solana/spl-token';
import { KEYS, VAULT, conn, keypair, payer, pda, send, u64le } from './common';

const ROUTER = new PublicKey(process.env.CCIP_ROUTER ?? 'Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C');
const HOME_SELECTOR = BigInt(process.env.HOME_SELECTOR ?? '10344971235874465080'); // Base Sepolia
const GAS_LIMIT = BigInt(process.env.HOME_GAS ?? 300_000);
const DECIMALS = 8;

const state = pda([Buffer.from('state')], VAULT);
const inbox = pda([Buffer.from('inbox')], VAULT);
const vault = pda([Buffer.from('vault')], VAULT);
const sender = pda([Buffer.from('ccip_sender')], VAULT);
const tokenConfig = (mint: PublicKey) => pda([Buffer.from('token'), mint.toBuffer()], VAULT);
const disc = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const hex = (k: PublicKey) => `0x${k.toBuffer().toString('hex')}`;
const evm = (a: string, len: 20 | 32) => {
  const raw = Buffer.from(a.replace(/^0x/, ''), 'hex');
  if (raw.length !== 20) throw new Error(`not an EVM address: ${a}`);
  return len === 20 ? raw : Buffer.concat([Buffer.alloc(12), raw]);
};
const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });

/** The router's ccip_send accounts for a message from `authority` to `selector`, fee in native SOL. */
async function routerAccounts(authority: PublicKey, selector: bigint) {
  const sel = u64le(selector);
  const config = pda([Buffer.from('config')], ROUTER);
  const data = (await conn.getAccountInfo(config))!.data;
  const feeQuoter = new PublicKey(data.subarray(82, 114));
  const rmn = new PublicKey(data.subarray(114, 146));
  const link = new PublicKey(data.subarray(146, 178));
  const billingSigner = pda([Buffer.from('fee_billing_signer')], ROUTER);
  return [
    ro(config),
    rw(pda([Buffer.from('dest_chain_state'), sel], ROUTER)),
    rw(pda([Buffer.from('nonce'), sel, authority.toBuffer()], ROUTER)),
    rw(authority),
    ro(SystemProgram.programId),
    ro(TOKEN_PROGRAM_ID),
    ro(NATIVE_MINT),
    ro(PublicKey.default), // no fee token account: the fee is native SOL
    rw(getAssociatedTokenAddressSync(NATIVE_MINT, billingSigner, true, TOKEN_PROGRAM_ID)),
    ro(billingSigner),
    ro(feeQuoter),
    ro(pda([Buffer.from('config')], feeQuoter)),
    ro(pda([Buffer.from('dest_chain'), sel], feeQuoter)),
    ro(pda([Buffer.from('fee_billing_token_config'), NATIVE_MINT.toBuffer()], feeQuoter)),
    ro(pda([Buffer.from('fee_billing_token_config'), link.toBuffer()], feeQuoter)),
    ro(rmn),
    ro(pda([Buffer.from('curses')], rmn)),
    ro(pda([Buffer.from('config')], rmn)),
  ];
}

const [cmd, ...args] = process.argv.slice(2);
const me = payer();

if (cmd === 'addresses') {
  console.log(
    JSON.stringify(
      {
        program: VAULT.toBase58(),
        programBytes32: hex(VAULT),
        sender: sender.toBase58(),
        senderBytes32: hex(sender),
        accounts: [hex(state), hex(inbox)],
        writableBitmap: 2,
      },
      null,
      2,
    ),
  );
} else if (cmd === 'init') {
  // EVM extra args: tag 0x181dcf10, then gas limit (u128 LE) and out-of-order execution on.
  const gas = Buffer.alloc(16);
  gas.writeBigUInt64LE(GAS_LIMIT);
  const extra = Buffer.concat([Buffer.from('181dcf10', 'hex'), gas, Buffer.from([1])]);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(extra.length);
  await send(
    [
      new TransactionInstruction({
        programId: VAULT,
        keys: [
          rw(state),
          rw(inbox),
          rw(sender),
          ro(vault),
          { pubkey: me.publicKey, isSigner: true, isWritable: true },
          ro(SystemProgram.programId),
        ],
        data: Buffer.concat([
          disc('initialize'),
          ROUTER.toBuffer(),
          u64le(HOME_SELECTOR),
          evm(args[0], 32),
          len,
          extra,
        ]),
      }),
    ],
    [me],
    'initialized',
  );
} else if (cmd === 'mint') {
  const symbol = args[0] ?? 'TSLAx';
  const path = `${KEYS}${symbol.toLowerCase()}-mint.json`;
  const mint = existsSync(path) ? keypair(path) : Keypair.generate();
  writeFileSync(path, JSON.stringify([...mint.secretKey]), { mode: 0o600 });
  const ata = getAssociatedTokenAddressSync(mint.publicKey, me.publicKey, false, TOKEN_2022_PROGRAM_ID);
  const ixs: TransactionInstruction[] = [];
  if (!(await conn.getAccountInfo(mint.publicKey))) {
    // As xStocks: Token-2022 with a scaled UI amount (the multiplier a split or dividend changes).
    const space = getMintLen([ExtensionType.ScaledUiAmountConfig]);
    ixs.push(
      SystemProgram.createAccount({
        fromPubkey: me.publicKey,
        newAccountPubkey: mint.publicKey,
        lamports: await conn.getMinimumBalanceForRentExemption(space),
        space,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeScaledUiAmountConfigInstruction(mint.publicKey, me.publicKey, 1, TOKEN_2022_PROGRAM_ID),
      createInitializeMintInstruction(mint.publicKey, DECIMALS, me.publicKey, null, TOKEN_2022_PROGRAM_ID),
    );
  }
  ixs.push(
    new TransactionInstruction({
      programId: VAULT,
      keys: [
        ro(state),
        rw(tokenConfig(mint.publicKey)),
        ro(mint.publicKey),
        { pubkey: me.publicKey, isSigner: true, isWritable: true },
        ro(SystemProgram.programId),
      ],
      data: Buffer.concat([disc('set_token'), Buffer.from([1])]),
    }),
    createAssociatedTokenAccountIdempotentInstruction(
      me.publicKey,
      ata,
      me.publicKey,
      mint.publicKey,
      TOKEN_2022_PROGRAM_ID,
    ),
    createMintToInstruction(
      mint.publicKey,
      ata,
      me.publicKey,
      100n * 10n ** BigInt(DECIMALS),
      [],
      TOKEN_2022_PROGRAM_ID,
    ),
  );
  await send(
    ixs,
    ixs.length > 3 ? [me, mint] : [me],
    `${symbol} stand-in ${mint.publicKey.toBase58()} (${hex(mint.publicKey)})`,
  );
} else if (cmd === 'give') {
  // Mint test tokens to someone else's wallet (the payer is the stand-in's mint authority): creates their token
  // account when they have none.
  const mint = new PublicKey(args[0]);
  const to = new PublicKey(args[1]);
  const amount = BigInt(Math.round(Number(args[2] ?? 10) * 10 ** DECIMALS));
  const ata = getAssociatedTokenAddressSync(mint, to, true, TOKEN_2022_PROGRAM_ID);
  await send(
    [
      createAssociatedTokenAccountIdempotentInstruction(me.publicKey, ata, to, mint, TOKEN_2022_PROGRAM_ID),
      createMintToInstruction(mint, ata, me.publicKey, amount, [], TOKEN_2022_PROGRAM_ID),
    ],
    [me],
    `gave ${args[2] ?? 10} to ${to.toBase58()}`,
  );
} else if (cmd === 'lock') {
  const mint = new PublicKey(args[0]);
  const amount = BigInt(Math.round(Number(args[1]) * 10 ** DECIMALS));
  const maxFee = BigInt(process.env.MAX_FEE ?? 100_000_000); // 0.1 SOL
  const keys = [
    rw(state),
    rw(tokenConfig(mint)),
    ro(mint),
    rw(getAssociatedTokenAddressSync(mint, me.publicKey, false, TOKEN_2022_PROGRAM_ID)),
    rw(getAssociatedTokenAddressSync(mint, vault, true, TOKEN_2022_PROGRAM_ID)),
    ro(vault),
    rw(sender),
    { pubkey: me.publicKey, isSigner: true, isWritable: true },
    ro(ROUTER),
    ro(TOKEN_2022_PROGRAM_ID),
    ro(ASSOCIATED_TOKEN_PROGRAM_ID),
    ro(SystemProgram.programId),
    ...(await routerAccounts(sender, HOME_SELECTOR)),
  ];
  await send(
    [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      new TransactionInstruction({
        programId: VAULT,
        keys,
        data: Buffer.concat([disc('lock'), u64le(amount), evm(args[2], 20), u64le(maxFee)]),
      }),
    ],
    [me],
    `locked ${args[1]}`,
  );
} else if (cmd === 'inbox') {
  const d = (await conn.getAccountInfo(inbox))!.data;
  const n = d.readUInt32LE(9);
  for (let i = 0; i < n; i++) {
    const e = d.subarray(13 + i * 105, 13 + (i + 1) * 105);
    console.log(i, {
      id: `0x${e.subarray(0, 32).toString('hex')}`,
      to: new PublicKey(e.subarray(32, 64)).toBase58(),
      mint: new PublicKey(e.subarray(64, 96)).toBase58(),
      amount: e.readBigUInt64LE(96).toString(),
      settled: e[104] === 1,
    });
  }
  if (!n) console.log('inbox empty');
} else if (cmd === 'settle') {
  const index = Number(args[0]);
  const d = (await conn.getAccountInfo(inbox))!.data;
  const e = d.subarray(13 + index * 105, 13 + (index + 1) * 105);
  const to = new PublicKey(e.subarray(32, 64));
  const mint = new PublicKey(e.subarray(64, 96));
  await send(
    [
      new TransactionInstruction({
        programId: VAULT,
        keys: [
          ro(state),
          rw(inbox),
          rw(tokenConfig(mint)),
          ro(mint),
          ro(vault),
          rw(getAssociatedTokenAddressSync(mint, vault, true, TOKEN_2022_PROGRAM_ID)),
          ro(to),
          rw(getAssociatedTokenAddressSync(mint, to, true, TOKEN_2022_PROGRAM_ID)),
          { pubkey: me.publicKey, isSigner: true, isWritable: true },
          ro(TOKEN_2022_PROGRAM_ID),
          ro(ASSOCIATED_TOKEN_PROGRAM_ID),
          ro(SystemProgram.programId),
        ],
        data: Buffer.concat([disc('settle'), Buffer.from([index])]),
      }),
    ],
    [me],
    `settled ${index} to ${to.toBase58()}`,
  );
} else {
  console.log(
    'commands: addresses | init <gateway> | mint [symbol] | give <mint> <wallet> [n] | lock <mint> <amount> <beneficiary> | inbox | settle <index>',
  );
}
