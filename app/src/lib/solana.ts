/**
 * Solana, for collateral locked there behind a note on another chain (docs/SOLANA.md): the browser wallet, the
 * vault's lock and pay-out transactions, and the reads the app shows. @solana/web3.js loads only when one of these
 * runs (a separate chunk): a visitor who never touches Solana does not download it.
 *
 * The wallet only signs; this module sends the transaction to the cluster the note's config names, so it does not
 * matter which network the wallet itself is set to.
 */
import type { Connection, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import {
  decodeSolanaInbox,
  SOLANA_EXPLORER,
  TOKEN_2022_PROGRAM,
  type ServedSolana,
  type SolanaInboxEntry,
  faucetMemo,
  SOLANA_MEMO_PROGRAM,
} from '@sn/core';

export const web3 = () => import('@solana/web3.js');
export type Web3 = Awaited<ReturnType<typeof web3>>;

export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const WSOL = 'So11111111111111111111111111111111111111112';
/** Anchor discriminators: sha256("global:lock" | "global:settle" | "event:Locked"), first 8 bytes. */
const LOCK = [21, 19, 208, 43, 237, 62, 255, 87];
const SETTLE = [175, 42, 185, 87, 144, 131, 102, 212];
const LOCKED_EVENT = [188, 53, 118, 62, 64, 12, 198, 84];
/** The most SOL a lock may spend on the CCIP fee (what the router does not take comes back): 0.1 SOL. */
export const MAX_LOCK_FEE_LAMPORTS = 100_000_000n;

// --- The wallet ---------------------------------------------------------------------------------------------------

/** What Phantom, Solflare and Backpack inject: enough to connect and sign. */
export interface SolanaProvider {
  publicKey: { toBase58(): string } | null;
  connect(opts?: { onlyIfTrusted?: boolean }): Promise<unknown>;
  disconnect?(): Promise<void>;
  signTransaction<T extends Transaction>(tx: T): Promise<T>;
  on?(ev: string, f: (...a: unknown[]) => void): void;
  removeListener?(ev: string, f: (...a: unknown[]) => void): void;
}

/** The Solana wallets this browser has, by name. */
export function solanaWallets(): Array<{ name: string; provider: SolanaProvider }> {
  const w = window as unknown as {
    phantom?: { solana?: SolanaProvider };
    solflare?: SolanaProvider & { isSolflare?: boolean };
    backpack?: SolanaProvider;
    solana?: SolanaProvider & { isPhantom?: boolean };
    __snSolanaTest?: SolanaProvider;
  };
  const out: Array<{ name: string; provider: SolanaProvider }> = [];
  const add = (name: string, p: SolanaProvider | undefined) => {
    if (p && typeof p.signTransaction === 'function' && !out.some((o) => o.provider === p))
      out.push({ name, provider: p });
  };
  add('Test wallet', w.__snSolanaTest);
  add('Phantom', w.phantom?.solana);
  add('Solflare', w.solflare?.isSolflare ? w.solflare : undefined);
  add('Backpack', w.backpack);
  add('Solana wallet', w.solana);
  return out;
}

// --- Addresses and instructions -----------------------------------------------------------------------------------

export const enc = (s: string) => new TextEncoder().encode(s);
export const u64le = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};
export const cat = (...parts: Array<Uint8Array | number[]>) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
export const pda = (w: Web3, seeds: Uint8Array[], program: PublicKey) =>
  w.PublicKey.findProgramAddressSync(seeds, program)[0];
export const ata = (w: Web3, mint: PublicKey, owner: PublicKey, tokenProgram: PublicKey) =>
  pda(w, [owner.toBytes(), tokenProgram.toBytes(), mint.toBytes()], new w.PublicKey(ATA_PROGRAM));
export const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
export const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
export const signer = (pubkey: PublicKey) => ({ pubkey, isSigner: true, isWritable: true });

const conns = new Map<string, Connection>();
export async function connOf(rpc: string): Promise<{ w: Web3; conn: Connection }> {
  const w = await web3();
  let conn = conns.get(rpc);
  if (!conn) {
    conn = new w.Connection(rpc, 'confirmed');
    conns.set(rpc, conn);
  }
  return { w, conn };
}

/** The CCIP router's accounts for a message from the vault's sender address to `selector`, fee in SOL. */
export async function routerAccounts(
  w: Web3,
  conn: Connection,
  router: PublicKey,
  sender: PublicKey,
  selector: bigint,
) {
  const sel = u64le(selector);
  const config = pda(w, [enc('config')], router);
  const acc = await conn.getAccountInfo(config);
  if (!acc) throw new Error('The Chainlink CCIP router is not on this Solana cluster.');
  const key = (at: number) => new w.PublicKey(acc.data.subarray(at, at + 32));
  const feeQuoter = key(82);
  const rmn = key(114);
  const link = key(146);
  const wsol = new w.PublicKey(WSOL);
  const tokenProgram = new w.PublicKey(TOKEN_PROGRAM);
  const billing = pda(w, [enc('fee_billing_signer')], router);
  return [
    ro(config),
    rw(pda(w, [enc('dest_chain_state'), sel], router)),
    rw(pda(w, [enc('nonce'), sel, sender.toBytes()], router)),
    rw(sender),
    ro(w.SystemProgram.programId),
    ro(tokenProgram),
    ro(wsol),
    ro(w.PublicKey.default), // no fee token account: the fee is paid in SOL
    rw(ata(w, wsol, billing, tokenProgram)),
    ro(billing),
    ro(feeQuoter),
    ro(pda(w, [enc('config')], feeQuoter)),
    ro(pda(w, [enc('dest_chain'), sel], feeQuoter)),
    ro(pda(w, [enc('fee_billing_token_config'), wsol.toBytes()], feeQuoter)),
    ro(pda(w, [enc('fee_billing_token_config'), link.toBytes()], feeQuoter)),
    ro(rmn),
    ro(pda(w, [enc('curses')], rmn)),
    ro(pda(w, [enc('config')], rmn)),
  ];
}

export async function signAndSend(
  w: Web3,
  conn: Connection,
  wallet: SolanaProvider,
  ixs: TransactionInstruction[],
): Promise<string> {
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first.');
  const payer = new w.PublicKey(wallet.publicKey.toBase58());
  const latest = await conn.getLatestBlockhash('confirmed');
  const tx = new w.Transaction({ feePayer: payer, ...latest }).add(...ixs);
  // Run it first: a refusal reads better from the program's own log than from the wallet.
  const sim = await conn.simulateTransaction(tx);
  if (sim.value.err) throw new Error(solanaRefusal(sim.value.logs ?? []));
  const signed = await wallet.signTransaction(tx);
  const sig = await conn.sendRawTransaction(signed.serialize());
  const done = await conn.confirmTransaction({ signature: sig, ...latest }, 'confirmed');
  if (done.value.err) throw new Error(`The transaction failed on Solana (${sig}).`);
  return sig;
}

/** Why the vault or the token program refused, in plain words. */
function solanaRefusal(logs: string[]): string {
  const text = logs.join('\n');
  if (/insufficient lamports|insufficient funds for rent/i.test(text))
    return 'This Solana wallet does not hold enough SOL for the Chainlink CCIP fee (keep about 0.15 SOL).';
  if (/insufficient funds/i.test(text)) return 'This Solana wallet does not hold that many tokens.';
  if (/Paused/.test(text)) return 'The vault on Solana is paused.';
  if (/TokenNotAllowed/.test(text)) return 'The vault does not accept this token.';
  if (/NotInInbox/.test(text)) return 'This has already been paid out or applied.';
  if (/NotVerified/.test(text)) return 'This Solana wallet is not verified for this note yet.';
  if (/NotOpen/.test(text)) return 'This note is not taking subscriptions on Solana now.';
  if (/OverCap/.test(text)) return 'Fewer units than that are left on Solana.';
  if (/NoUnits/.test(text)) return 'This Solana wallet holds no units of the note.';
  const anchor = /Error Message: (.+?)\.?$/m.exec(text);
  return `Solana refused the transaction${anchor ? `: ${anchor[1]}` : ''}.`;
}

// --- Reads --------------------------------------------------------------------------------------------------------

export const solanaTxLink = (cfg: ServedSolana, sig: string) => SOLANA_EXPLORER('tx', sig, cfg.chain);
export const solanaAddressLink = (cfg: ServedSolana, a: string) => SOLANA_EXPLORER('address', a, cfg.chain);

/** What `owner` holds on Solana: SOL (lamports) and each of the config's tokens (base units). */
export async function solanaBalances(
  cfg: ServedSolana,
  owner: string,
): Promise<{ lamports: bigint; tokens: Record<string, bigint> }> {
  const { w, conn } = await connOf(cfg.rpc);
  const me = new w.PublicKey(owner);
  const t22 = new w.PublicKey(TOKEN_2022_PROGRAM);
  const syms = Object.keys(cfg.tokens);
  const accounts = await conn.getMultipleAccountsInfo([
    me,
    ...syms.map((s) => ata(w, new w.PublicKey(cfg.tokens[s].mint), me, t22)),
  ]);
  const tokens: Record<string, bigint> = {};
  syms.forEach((s, i) => {
    const d = accounts[i + 1]?.data;
    tokens[s] = d && d.length >= 72 ? new DataView(d.buffer, d.byteOffset, d.length).getBigUint64(64, true) : 0n;
  });
  return { lamports: BigInt(accounts[0]?.lamports ?? 0), tokens };
}

/**
 * Ask the cluster's faucet for test copies of `symbol` (test clusters only): 1 lamport to the faucet's address with
 * a memo naming the token. The faucet's bot mints them to this wallet within about a minute, once a day.
 */
export async function requestTestTokens(cfg: ServedSolana, wallet: SolanaProvider, symbol: string): Promise<string> {
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first.');
  if (!cfg.faucet || !cfg.tokens[symbol]?.testCopy) throw new Error(`There is no faucet for ${symbol} here.`);
  const { w, conn } = await connOf(cfg.rpc);
  const me = new w.PublicKey(wallet.publicKey.toBase58());
  return signAndSend(w, conn, wallet, [
    w.SystemProgram.transfer({ fromPubkey: me, toPubkey: new w.PublicKey(cfg.faucet), lamports: 1 }),
    new w.TransactionInstruction({
      programId: new w.PublicKey(SOLANA_MEMO_PROGRAM),
      keys: [],
      data: new TextEncoder().encode(faucetMemo(symbol)) as never,
    }),
  ]);
}

/** Releases the vault has received from the gateway (paid out or waiting), newest slot last. */
export async function solanaInbox(cfg: ServedSolana): Promise<SolanaInboxEntry[]> {
  const { w, conn } = await connOf(cfg.rpc);
  const acc = await conn.getAccountInfo(new w.PublicKey(cfg.inbox));
  return acc ? decodeSolanaInbox(acc.data) : [];
}

// --- Transactions -------------------------------------------------------------------------------------------------

/**
 * Lock `amount` (base units) of `symbol` in the vault; the receipts are minted to `beneficiary` (an EVM address) on
 * the note's chain once Chainlink CCIP delivers the message. Returns the Solana transaction and the CCIP message id.
 */
export async function lockOnSolana(
  cfg: ServedSolana,
  wallet: SolanaProvider,
  symbol: string,
  amount: bigint,
  beneficiary: string,
): Promise<{ signature: string; messageId?: string }> {
  const t = cfg.tokens[symbol];
  if (!t) throw new Error(`${symbol} is not accepted by the vault.`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(beneficiary)) throw new Error('Connect the wallet that issues the note first.');
  if (amount <= 0n) throw new Error('Enter an amount to lock.');
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first.');
  const { w, conn } = await connOf(cfg.rpc);
  const program = new w.PublicKey(cfg.program);
  const me = new w.PublicKey(wallet.publicKey.toBase58());
  const mint = new w.PublicKey(t.mint);
  const t22 = new w.PublicKey(TOKEN_2022_PROGRAM);
  const vault = new w.PublicKey(cfg.vault);
  const sender = new w.PublicKey(cfg.sender);
  const router = new w.PublicKey(cfg.router);
  const to = Uint8Array.from(
    beneficiary
      .slice(2)
      .match(/../g)!
      .map((h) => parseInt(h, 16)),
  );
  const sig = await signAndSend(w, conn, wallet, [
    w.ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    new w.TransactionInstruction({
      programId: program,
      keys: [
        rw(new w.PublicKey(cfg.state)),
        rw(new w.PublicKey(t.tokenConfig)),
        ro(mint),
        rw(ata(w, mint, me, t22)),
        rw(new w.PublicKey(t.vaultToken)),
        ro(vault),
        rw(sender),
        signer(me),
        ro(router),
        ro(t22),
        ro(new w.PublicKey(ATA_PROGRAM)),
        ro(w.SystemProgram.programId),
        ...(await routerAccounts(w, conn, router, sender, BigInt(cfg.homeSelector))),
      ],
      data: cat(LOCK, u64le(amount), to, u64le(MAX_LOCK_FEE_LAMPORTS)) as never,
    }),
  ]);
  return { signature: sig, messageId: await lockMessageId(conn, sig).catch(() => undefined) };
}

/** The CCIP message id of a lock, from the vault's Locked event in the transaction's log. */
async function lockMessageId(conn: Connection, sig: string): Promise<string | undefined> {
  const tx = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  for (const line of tx?.meta?.logMessages ?? []) {
    const m = /^Program data: (.+)$/.exec(line);
    if (!m) continue;
    const b = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
    // Locked: discriminator, lock id, mint, from (32 each), beneficiary (20), amount (8), message id (32).
    if (b.length >= 164 && LOCKED_EVENT.every((x, i) => b[i] === x))
      return `0x${Array.from(b.subarray(132, 164), (x) => x.toString(16).padStart(2, '0')).join('')}`;
  }
  return undefined;
}

/** Pay inbox entry `e` out to its recipient (anyone may; the signer pays the fee and, once, the token account). */
export async function settleOnSolana(cfg: ServedSolana, wallet: SolanaProvider, e: SolanaInboxEntry): Promise<string> {
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first.');
  const { w, conn } = await connOf(cfg.rpc);
  const me = new w.PublicKey(wallet.publicKey.toBase58());
  const mint = new w.PublicKey(e.mint);
  const to = new w.PublicKey(e.to);
  const t22 = new w.PublicKey(TOKEN_2022_PROGRAM);
  const program = new w.PublicKey(cfg.program);
  const vault = new w.PublicKey(cfg.vault);
  return signAndSend(w, conn, wallet, [
    new w.TransactionInstruction({
      programId: program,
      keys: [
        ro(new w.PublicKey(cfg.state)),
        rw(new w.PublicKey(cfg.inbox)),
        rw(pda(w, [enc('token'), mint.toBytes()], program)),
        ro(mint),
        ro(vault),
        rw(ata(w, mint, vault, t22)),
        ro(to),
        rw(ata(w, mint, to, t22)),
        signer(me),
        ro(t22),
        ro(new w.PublicKey(ATA_PROGRAM)),
        ro(w.SystemProgram.programId),
      ],
      data: cat(SETTLE, [e.index]) as never,
    }),
  ]);
}
