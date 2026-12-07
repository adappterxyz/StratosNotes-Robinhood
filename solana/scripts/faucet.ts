/**
 * A public faucet for the test copies of xStocks on devnet (TSLAx…): notes.markets made them, so its key is their
 * mint authority and nobody else can get any. A wallet asks on-chain, with no server in between:
 *
 *   one transaction that sends 1 lamport to the faucet's address (this key) with the memo
 *   "notes.markets faucet <SYMBOL>"
 *
 * and this bot mints AMOUNT of that token to the wallet that paid for the transaction, once a day per wallet and
 * token. The app's "Get test TSLAx" button sends exactly that (app/src/lib/solana.ts: requestTestTokens; the
 * request's shape is faucetRequestOf in packages/core).
 *
 *   npx tsx scripts/faucet.ts            # loop, every INTERVAL seconds (default 20)
 *   npx tsx scripts/faucet.ts --once
 *
 * SOLANA_KEY (default ~/.config/solana/id.json) is the mint authority and pays the fees (and the rent of a new token
 * account, about 0.002 SOL); CLUSTER (default devnet) names deployments/solana/<cluster>.json, whose test copies are
 * the tokens served. AMOUNT (default 10), EVERY (seconds between gifts to one wallet, default 86400), DAILY_CAP
 * (tokens a day in all, default 2000). Refuses to run on a record that is not a test cluster. State (the last
 * request seen, who was served when) is kept in deployments/local/solana-faucet.json; without it the bot starts
 * from now and serves nothing older.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { PublicKey, type ParsedInstruction } from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { conn, payer, send } from './common';
import { faucetRequestOf } from '@sn/core';

const log = (s: string) => console.log(`[solana-faucet] ${s}`);
const me = payer();
const cluster = process.env.CLUSTER ?? 'devnet';
if (cluster !== 'devnet') throw new Error('the faucet mints test copies: devnet only');
const record = JSON.parse(
  readFileSync(new URL(`../../deployments/solana/${cluster}.json`, import.meta.url), 'utf8'),
) as { tokens: Record<string, { mint: string; decimals: number; testCopy?: boolean }> };
const tokens = Object.fromEntries(Object.entries(record.tokens).filter(([, t]) => t.testCopy));
if (!Object.keys(tokens).length) throw new Error(`deployments/solana/${cluster}.json has no test copy to give`);
const AMOUNT = Number(process.env.AMOUNT ?? 10);
const EVERY = Number(process.env.EVERY ?? 86_400);
const DAILY_CAP = Number(process.env.DAILY_CAP ?? 2_000);

const dir = new URL('../../deployments/local/', import.meta.url).pathname;
const file = `${dir}solana-faucet.json`;
type State = { last?: string; served: Record<string, number>; day: string; given: number };
const state: State = existsSync(file)
  ? (JSON.parse(readFileSync(file, 'utf8')) as State)
  : { served: {}, day: '', given: 0 };
const save = () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2));
};

async function give(symbol: string, to: PublicKey) {
  const t = tokens[symbol];
  const mint = new PublicKey(t.mint);
  const ata = getAssociatedTokenAddressSync(mint, to, true, TOKEN_2022_PROGRAM_ID);
  return send(
    [
      createAssociatedTokenAccountIdempotentInstruction(me.publicKey, ata, to, mint, TOKEN_2022_PROGRAM_ID),
      createMintToInstruction(
        mint,
        ata,
        me.publicKey,
        BigInt(Math.round(AMOUNT * 10 ** t.decimals)),
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    ],
    [me],
  );
}

async function pass() {
  // Newest first, back to the last request handled.
  const sigs = await conn.getSignaturesForAddress(me.publicKey, { until: state.last, limit: 200 });
  if (!state.last) {
    // First run: start from now.
    state.last = sigs[0]?.signature;
    save();
    log(`started; watching ${me.publicKey.toBase58()} for requests (${Object.keys(tokens).join(', ')})`);
    return;
  }
  for (const s of sigs.reverse()) {
    if (!s.err) {
      const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
      const keys = tx?.transaction.message.accountKeys ?? [];
      const req = faucetRequestOf({
        feePayer: keys[0]?.pubkey.toBase58() ?? '',
        faucet: me.publicKey.toBase58(),
        instructions: (tx?.transaction.message.instructions ?? []).map((ix) => ({
          program: ix.programId.toBase58(),
          parsed: (ix as ParsedInstruction).parsed,
        })),
      });
      if (req && req.wallet !== me.publicKey.toBase58()) await serve(req.symbol, req.wallet, s.signature);
    }
    state.last = s.signature;
    save();
  }
}

async function serve(symbol: string, wallet: string, request: string) {
  if (!tokens[symbol]) return log(`${wallet} asked for ${symbol}: not a test copy here`);
  const now = Math.floor(Date.now() / 1000);
  const day = new Date().toISOString().slice(0, 10);
  if (state.day !== day) Object.assign(state, { day, given: 0 });
  const key = `${wallet}:${symbol}`;
  if (now - (state.served[key] ?? 0) < EVERY) return log(`${wallet} asked for ${symbol} again within the wait`);
  if (state.given + AMOUNT > DAILY_CAP) return log(`${wallet} asked for ${symbol}: today's cap is reached`);
  // Marked before the mint: a crash in between costs one wallet a day's wait, never a second gift.
  state.served[key] = now;
  state.given += AMOUNT;
  save();
  try {
    const sig = await give(symbol, new PublicKey(wallet));
    log(`gave ${AMOUNT} ${symbol} to ${wallet}: ${sig} (request ${request})`);
  } catch (err) {
    delete state.served[key];
    state.given -= AMOUNT;
    save();
    log(`could not give ${symbol} to ${wallet}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
}

const once = process.argv.includes('--once');
for (;;) {
  try {
    await pass();
  } catch (err) {
    log(`error: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    if (once) process.exit(1);
  }
  if (once) break;
  await new Promise((r) => setTimeout(r, Number(process.env.INTERVAL ?? 20) * 1000));
}
