/**
 * Pay out releases waiting in the vault's inbox (docs/SOLANA.md): a release sent by the home gateway is written to
 * the inbox by Chainlink CCIP, and `settle(index)` moves the tokens to the recipient's token account. Anyone can
 * call it; this bot does, so nobody has to. It pays the transaction fee, and the rent of the recipient's token
 * account when that does not exist yet.
 *
 *   npx tsx scripts/settler.ts            # loop, every INTERVAL seconds (default 60)
 *   npx tsx scripts/settler.ts --once
 *
 * SOLANA_KEY (default ~/.config/solana/id.json) pays; SOLANA_RPC (default devnet). An entry that fails is logged
 * and retried on the next pass (a paused vault, a mint paused by its issuer); the others are still paid.
 */
import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { VAULT, conn, payer, pda, send } from './common';

const state = pda([Buffer.from('state')], VAULT);
const inbox = pda([Buffer.from('inbox')], VAULT);
const vault = pda([Buffer.from('vault')], VAULT);
const tokenConfig = (mint: PublicKey) => pda([Buffer.from('token'), mint.toBuffer()], VAULT);
const settleDisc = createHash('sha256').update('global:settle').digest().subarray(0, 8);
const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const log = (s: string) => console.log(`[solana-settler] ${s}`);
const me = payer();
const tokenPrograms = new Map<string, PublicKey>();

/** Unsettled inbox entries (8-byte discriminator, next u8, a vector of 105-byte entries). */
async function waiting() {
  const acc = await conn.getAccountInfo(inbox);
  if (!acc) throw new Error(`no inbox account ${inbox.toBase58()}: is the vault initialized on this cluster?`);
  const d = acc.data;
  const n = d.readUInt32LE(9);
  const out: Array<{ index: number; id: string; to: PublicKey; mint: PublicKey; amount: bigint }> = [];
  for (let i = 0; i < n; i++) {
    const e = d.subarray(13 + i * 105, 13 + (i + 1) * 105);
    if (e[104] === 1) continue;
    out.push({
      index: i,
      id: `0x${e.subarray(0, 32).toString('hex')}`,
      to: new PublicKey(e.subarray(32, 64)),
      mint: new PublicKey(e.subarray(64, 96)),
      amount: e.readBigUInt64LE(96),
    });
  }
  return out;
}

async function pass() {
  for (const e of await waiting()) {
    try {
      let program = tokenPrograms.get(e.mint.toBase58());
      if (!program) {
        const mint = await conn.getAccountInfo(e.mint);
        if (!mint) throw new Error(`no mint account ${e.mint.toBase58()}`);
        program = mint.owner;
        tokenPrograms.set(e.mint.toBase58(), program);
      }
      const sig = await send(
        [
          new TransactionInstruction({
            programId: VAULT,
            keys: [
              ro(state),
              rw(inbox),
              rw(tokenConfig(e.mint)),
              ro(e.mint),
              ro(vault),
              rw(getAssociatedTokenAddressSync(e.mint, vault, true, program)),
              ro(e.to),
              rw(getAssociatedTokenAddressSync(e.mint, e.to, true, program)),
              { pubkey: me.publicKey, isSigner: true, isWritable: true },
              ro(program),
              ro(ASSOCIATED_TOKEN_PROGRAM_ID),
              ro(SystemProgram.programId),
            ],
            data: Buffer.concat([settleDisc, Buffer.from([e.index])]),
          }),
        ],
        [me],
      );
      log(
        `release ${e.id} (inbox ${e.index}): paid ${e.amount} of ${e.mint.toBase58()} to ${e.to.toBase58()} (tx ${sig})`,
      );
    } catch (err) {
      log(`release ${e.id} (inbox ${e.index}): not paid, will retry: ${(err as Error).message.split('\n')[0]}`);
    }
  }
}

const once = process.argv.includes('--once');
const interval = Number(process.env.INTERVAL ?? 60) * 1000;
log(`vault ${VAULT.toBase58()}, inbox ${inbox.toBase58()}, paying from ${me.publicKey.toBase58()}`);
for (;;) {
  await pass().catch((err) => log(`pass failed: ${(err as Error).message.split('\n')[0]}`));
  if (once) break;
  await new Promise((r) => setTimeout(r, interval));
}
