/** Shared by the devnet scripts: connection, keys, sending. Keys are read from disk and never printed. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';

export const RPC = process.env.SOLANA_RPC ?? 'https://api.devnet.solana.com';
export const conn = new Connection(RPC, 'confirmed');
export const keypair = (path: string) =>
  Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path.replace(/^~/, homedir()), 'utf8'))));
export const payer = () => keypair(process.env.SOLANA_KEY ?? '~/.config/solana/id.json');
export const KEYS = new URL('../../.keys/solana/', import.meta.url).pathname;

export const VAULT = new PublicKey('7sMtYjq1ftNAWJKp524LYhUJsyjNyrb6dGtENyn6KHPY');
export const ACCESS = new PublicKey('9dm1LhMm1BiRTjBbZbz9FqEtToj8rDT4SvDmwqUrnt8T');
export const pda = (seeds: (Buffer | Uint8Array)[], program: PublicKey) =>
  PublicKey.findProgramAddressSync(seeds, program)[0];
export const u64le = (n: bigint | number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

export async function send(ixs: TransactionInstruction[], signers: Keypair[], label = '') {
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, {
    commitment: 'confirmed',
  });
  if (label) console.log(`${label}: ${sig}`);
  return sig;
}
