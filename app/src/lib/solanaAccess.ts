/**
 * Investing in a note from Solana (docs/SOLANA.md part 2): the notes_access program's transactions and the reads
 * the app shows. A Solana wallet pays USDC there once; the note's units are held for it at home by the hub; claims
 * are sent from Solana and paid there (through the route, less its fee) or to a home-chain address.
 * @solana/web3.js loads only when one of these runs (the same lazy chunk as lib/solana.ts).
 */
import type { PublicKey } from '@solana/web3.js';
import {
  ACCESS_POSITION_HOLDER_OFFSET,
  ACCESS_POSITION_SIZE,
  ACCESS_SUB_HOLDER_OFFSET,
  ACCESS_SUB_SIZE,
  ACCESS_SUB_SIZE_V1,
  accessHomeTag,
  accessNonceOf,
  accessPidBytes,
  accessSubIsOf,
  decodeAccessInbox,
  decodeAccessNote,
  decodeAccessPosition,
  decodeAccessSub,
  SOLANA_EXPLORER,
  type AccessInboxEntry,
  type AccessNote,
  type AccessPosition,
  type AccessSub,
  type ServedSolanaAccess,
} from '@sn/core';
import {
  ATA_PROGRAM,
  ata,
  cat,
  connOf,
  enc,
  pda,
  ro,
  routerAccounts,
  rw,
  signAndSend,
  signer,
  u64le,
  type SolanaProvider,
  type Web3,
} from './solana';

/** Anchor discriminators: sha256("global:<name>"), first 8 bytes. */
const SUBSCRIBE = [254, 28, 191, 138, 156, 179, 183, 53];
const CLAIM = [62, 198, 214, 193, 213, 159, 108, 210];
const CANCEL = [232, 219, 223, 41, 219, 236, 220, 190];
const APPLY_OPEN = [228, 11, 15, 125, 20, 158, 231, 90];
const APPLY_CONFIRMED = [247, 158, 43, 176, 137, 99, 102, 53];
const APPLY_PROCEEDS = [148, 185, 78, 103, 228, 136, 175, 47];
/** The most SOL a subscription or a claim may spend on the CCIP fee (the rest comes back): 0.1 SOL. */
export const MAX_ACCESS_FEE_LAMPORTS = 100_000_000n;

export const accessTxLink = (cfg: ServedSolanaAccess, sig: string) => SOLANA_EXPLORER('tx', sig, cfg.chain);
export const accessAddressLink = (cfg: ServedSolanaAccess, a: string) => SOLANA_EXPLORER('address', a, cfg.chain);

const keys = (w: Web3, cfg: ServedSolanaAccess) => {
  const program = new w.PublicKey(cfg.program);
  // One program serves several home chains: a home's notes, positions and inbox carry it in their addresses.
  const tag = accessHomeTag(cfg);
  return {
    program,
    state: new w.PublicKey(cfg.state),
    home: pda(w, [enc('home'), u64le(BigInt(cfg.homeSelector))], program),
    selector: u64le(BigInt(cfg.homeSelector)),
    inbox: new w.PublicKey(cfg.inbox),
    vault: new w.PublicKey(cfg.vault),
    sender: new w.PublicKey(cfg.sender),
    router: new w.PublicKey(cfg.router),
    mint: new w.PublicKey(cfg.cashMint),
    note: (pid: bigint) => pda(w, [enc('note'), tag, accessPidBytes(pid)], program),
    sub: (nonce: bigint) => pda(w, [enc('sub'), u64le(nonce)], program),
    position: (pid: bigint, holder: PublicKey) =>
      pda(w, [enc('pos'), tag, accessPidBytes(pid), holder.toBytes()], program),
    attestation: (wallet: PublicKey) => pda(w, [enc('attest'), wallet.toBytes()], program),
  };
};

// --- Reads --------------------------------------------------------------------------------------------------------

/** The note as offered on Solana (null: the issuer has not opened it there, or the OPEN has not been applied). */
export async function accessNote(cfg: ServedSolanaAccess, pid: bigint): Promise<AccessNote | null> {
  const { w, conn } = await connOf(cfg.rpc);
  const acc = await conn.getAccountInfo(keys(w, cfg).note(pid));
  return acc ? decodeAccessNote(acc.data) : null;
}

/** What `owner` holds on Solana to subscribe with: SOL (lamports) and the cash (base units). */
export async function accessBalances(
  cfg: ServedSolanaAccess,
  owner: string,
): Promise<{ lamports: bigint; cash: bigint }> {
  const { w, conn } = await connOf(cfg.rpc);
  const me = new w.PublicKey(owner);
  const k = keys(w, cfg);
  const mintAcc = await conn.getAccountInfo(k.mint);
  if (!mintAcc) throw new Error('The cash token is not on this Solana cluster.');
  const [sol, token] = await conn.getMultipleAccountsInfo([me, ata(w, k.mint, me, mintAcc.owner)]);
  const d = token?.data;
  return {
    lamports: BigInt(sol?.lamports ?? 0),
    cash: d && d.length >= 72 ? new DataView(d.buffer, d.byteOffset, d.length).getBigUint64(64, true) : 0n,
  };
}

/** A wallet's positions (units held for it at home) and its subscriptions, newest subscription first. */
export async function accessHoldings(
  cfg: ServedSolanaAccess,
  owner: string,
): Promise<{ positions: AccessPosition[]; subs: AccessSub[] }> {
  const { w, conn } = await connOf(cfg.rpc);
  const program = new w.PublicKey(cfg.program);
  const of = (dataSize: number, offset: number) =>
    conn.getProgramAccounts(program, { filters: [{ dataSize }, { memcmp: { offset, bytes: owner } }] });
  const [pos, subsNow, subsV1] = await Promise.all([
    of(ACCESS_POSITION_SIZE, ACCESS_POSITION_HOLDER_OFFSET),
    of(ACCESS_SUB_SIZE, ACCESS_SUB_HOLDER_OFFSET),
    of(ACCESS_SUB_SIZE_V1, ACCESS_SUB_HOLDER_OFFSET),
  ]);
  const subs = [...subsNow, ...subsV1];
  const k = keys(w, cfg);
  const me = new w.PublicKey(owner);
  return {
    // A position does not name its home: its address does.
    positions: pos.flatMap((a) => {
      const p = decodeAccessPosition(a.account.data);
      return p && p.units > 0n && k.position(p.pid, me).equals(a.pubkey) ? [p] : [];
    }),
    subs: subs
      .flatMap((a) => decodeAccessSub(a.account.data) ?? [])
      .filter((x) => accessSubIsOf(x, cfg))
      .sort((a, b) => Number(accessNonceOf(b.id) - accessNonceOf(a.id))),
  };
}

/** Hub messages the program has received (applied or waiting for anyone to apply them). */
export async function accessInbox(cfg: ServedSolanaAccess): Promise<AccessInboxEntry[]> {
  const { w, conn } = await connOf(cfg.rpc);
  const acc = await conn.getAccountInfo(new w.PublicKey(cfg.inbox));
  return acc ? decodeAccessInbox(acc.data) : [];
}

// --- Transactions -------------------------------------------------------------------------------------------------

/**
 * Subscribe to `units` whole units of note `pid`: pays units x price in the cash token and sends the subscription
 * to the note's chain over Chainlink CCIP. The units are the wallet's once the hub's answer comes back and is
 * applied (about an hour); a refusal returns the money.
 */
export async function subscribeFromSolana(
  cfg: ServedSolanaAccess,
  wallet: SolanaProvider,
  pid: bigint,
  units: bigint,
): Promise<string> {
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first.');
  if (units <= 0n) throw new Error('Enter how many units to subscribe to.');
  const { w, conn } = await connOf(cfg.rpc);
  const k = keys(w, cfg);
  const me = new w.PublicKey(wallet.publicKey.toBase58());
  const [stateAcc, mintAcc] = await conn.getMultipleAccountsInfo([k.state, k.mint]);
  if (!stateAcc || !mintAcc) throw new Error('Investing from Solana is not set up on this cluster.');
  // The next subscription's account is named by the program's counter: state.nonce + 1 (after the settings).
  const extraLen = new DataView(stateAcc.data.buffer, stateAcc.data.byteOffset).getUint32(144, true);
  const at = 148 + extraLen + 64;
  const view = new DataView(stateAcc.data.buffer, stateAcc.data.byteOffset);
  const nonce = view.getBigUint64(at + 1, true) + 1n;
  const verifier = new w.PublicKey(stateAcc.data.subarray(148 + extraLen + 32, 148 + extraLen + 64));
  const needsAttestation = !verifier.equals(w.PublicKey.default);
  const tokenProgram = mintAcc.owner;
  return signAndSend(w, conn, wallet, [
    w.ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    new w.TransactionInstruction({
      programId: k.program,
      keys: [
        rw(k.state),
        ro(k.home),
        rw(k.note(pid)),
        rw(k.sub(nonce)),
        // No verifier: no attestation account (the program id stands for "none").
        ro(needsAttestation ? k.attestation(me) : k.program),
        ro(k.mint),
        rw(ata(w, k.mint, me, tokenProgram)),
        rw(ata(w, k.mint, k.vault, tokenProgram)),
        ro(k.vault),
        rw(k.sender),
        signer(me),
        ro(k.router),
        ro(tokenProgram),
        ro(w.SystemProgram.programId),
        ...(await routerAccounts(w, conn, k.router, k.sender, BigInt(cfg.homeSelector))),
      ],
      data: cat(SUBSCRIBE, k.selector, accessPidBytes(pid), u64le(units), u64le(MAX_ACCESS_FEE_LAMPORTS)) as never,
    }),
  ]);
}

/**
 * Claim what note `pid` has paid on the wallet's units in its asset `asset` (1: cash). `home` empty: paid on
 * Solana through the route, less its fee. Otherwise an address on the note's chain, paid there in full.
 */
export async function claimFromSolana(
  cfg: ServedSolanaAccess,
  wallet: SolanaProvider,
  pid: bigint,
  asset: number,
  home?: string,
): Promise<string> {
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first.');
  if (home && !/^0x[0-9a-fA-F]{40}$/.test(home)) throw new Error('Enter an address on the note’s chain (0x…).');
  const { w, conn } = await connOf(cfg.rpc);
  const k = keys(w, cfg);
  const me = new w.PublicKey(wallet.publicKey.toBase58());
  const to = new Uint8Array(20);
  if (home)
    to.set(
      home
        .slice(2)
        .match(/../g)!
        .map((h) => parseInt(h, 16)),
    );
  return signAndSend(w, conn, wallet, [
    w.ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    new w.TransactionInstruction({
      programId: k.program,
      keys: [
        rw(k.state),
        ro(k.home),
        ro(k.position(pid, me)),
        rw(k.sender),
        signer(me),
        ro(k.router),
        ro(w.SystemProgram.programId),
        ...(await routerAccounts(w, conn, k.router, k.sender, BigInt(cfg.homeSelector))),
      ],
      data: cat(CLAIM, k.selector, accessPidBytes(pid), [asset], to, u64le(MAX_ACCESS_FEE_LAMPORTS)) as never,
    }),
  ]);
}

/**
 * Ask the note's chain to cancel a subscription it has not answered for ACCESS_CANCEL_AFTER. Its answer refunds the
 * wallet, or gives the units if they were issued after all.
 */
export async function cancelFromSolana(
  cfg: ServedSolanaAccess,
  wallet: SolanaProvider,
  sub: AccessSub,
): Promise<string> {
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first.');
  const { w, conn } = await connOf(cfg.rpc);
  const k = keys(w, cfg);
  const me = new w.PublicKey(wallet.publicKey.toBase58());
  return signAndSend(w, conn, wallet, [
    w.ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    new w.TransactionInstruction({
      programId: k.program,
      keys: [
        ro(k.state),
        rw(k.sub(accessNonceOf(sub.id))),
        ro(k.home),
        rw(k.sender),
        signer(me),
        ro(k.router),
        ro(w.SystemProgram.programId),
        ...(await routerAccounts(w, conn, k.router, k.sender, BigInt(cfg.homeSelector))),
      ],
      data: cat(CANCEL, u64le(MAX_ACCESS_FEE_LAMPORTS)) as never,
    }),
  ]);
}

/**
 * Apply a hub message waiting in the inbox (anyone may; the signer pays the fee and any account it creates):
 * an OPEN offers the note here, a CONFIRMED gives the units or the refund, a PROCEEDS pays the sponsor.
 */
export async function applyOnSolana(
  cfg: ServedSolanaAccess,
  wallet: SolanaProvider,
  e: AccessInboxEntry,
): Promise<string> {
  if (!wallet.publicKey) throw new Error('Connect a Solana wallet first.');
  const { w, conn } = await connOf(cfg.rpc);
  const k = keys(w, cfg);
  const me = new w.PublicKey(wallet.publicKey.toBase58());
  const system = ro(w.SystemProgram.programId);
  const ataProgram = ro(new w.PublicKey(ATA_PROGRAM));
  if (e.kind === 'open')
    return signAndSend(w, conn, wallet, [
      new w.TransactionInstruction({
        programId: k.program,
        keys: [ro(k.state), rw(k.inbox), rw(k.note(e.pid)), signer(me), system],
        data: cat(APPLY_OPEN, [e.index], k.selector, accessPidBytes(e.pid)) as never,
      }),
    ]);
  const mintAcc = await conn.getAccountInfo(k.mint);
  if (!mintAcc) throw new Error('The cash token is not on this Solana cluster.');
  const tokenProgram = mintAcc.owner;
  const vaultToken = rw(ata(w, k.mint, k.vault, tokenProgram));
  if (e.kind === 'confirmed') {
    const sub = k.sub(accessNonceOf(e.id));
    const subAcc = await conn.getAccountInfo(sub);
    const s = subAcc ? decodeAccessSub(subAcc.data) : null;
    if (!s) throw new Error('This answer has no subscription here.');
    const holder = new w.PublicKey(s.holder);
    return signAndSend(w, conn, wallet, [
      new w.TransactionInstruction({
        programId: k.program,
        keys: [
          ro(k.state),
          rw(sub),
          rw(k.inbox),
          rw(k.note(e.pid)),
          rw(k.position(e.pid, holder)),
          ro(holder),
          rw(ata(w, k.mint, holder, tokenProgram)),
          ro(k.mint),
          ro(k.vault),
          vaultToken,
          signer(me),
          ro(tokenProgram),
          ataProgram,
          system,
        ],
        data: cat(APPLY_CONFIRMED, [e.index]) as never,
      }),
    ]);
  }
  if (!e.account) throw new Error('This message names no recipient.');
  const recipient = new w.PublicKey(e.account);
  return signAndSend(w, conn, wallet, [
    new w.TransactionInstruction({
      programId: k.program,
      keys: [
        ro(k.state),
        rw(k.inbox),
        rw(k.note(e.pid)),
        ro(recipient),
        rw(ata(w, k.mint, recipient, tokenProgram)),
        ro(k.mint),
        ro(k.vault),
        vaultToken,
        signer(me),
        ro(tokenProgram),
        ataProgram,
        system,
      ],
      data: cat(APPLY_PROCEEDS, [e.index], k.selector) as never,
    }),
  ]);
}
