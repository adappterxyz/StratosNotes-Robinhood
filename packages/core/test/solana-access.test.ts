import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_SUB_SIZE_V1,
  accessHomeTag,
  accessSubIsOf,
  servedSolanaAccessFor,
  accessClaimNet,
  accessOwed,
  accessReleasable,
  accessHolder,
  accessNonceOf,
  accessPidBytes,
  accessUnitsLeft,
  CASH_TOKENS,
  checkSolanaAccess,
  decodeAccessInbox,
  decodeAccessNote,
  decodeAccessPosition,
  decodeAccessSub,
  servedSolanaAccess,
  servedSolanaEntries,
  SOLANA_USDC,
  solanaToBytes32,
  type SolanaAccessRecord,
  type SolanaDeployment,
} from '../src';

const devnet = () =>
  JSON.parse(
    readFileSync(new URL('../../../deployments/solana/devnet.json', import.meta.url), 'utf8'),
  ) as SolanaDeployment;
const access = (d: SolanaDeployment) => d.access as SolanaAccessRecord;

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
const u64 = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const disc = new Uint8Array(8).fill(9);
const WALLET = 'EqefR6GMNddodeUbRhrZ72fAKDDbUcrbR1VJTNQrkCSF';
const wallet = bytes(solanaToBytes32(WALLET).slice(2));

describe('the access part of the Solana record', () => {
  it('the devnet record is valid: USDC on both sides, a gateway of its own', () => {
    const d = devnet();
    expect(checkSolanaAccess(d)).toEqual([]);
    expect(access(d).cashMint).toBe(SOLANA_USDC['solana-devnet'].mint);
    expect(access(d).home.cash).toBe(CASH_TOKENS['base-sepolia']);
    expect(access(d).home.gateway).not.toBe(d.home.gateway);
  });

  it('a record without it is valid and serves no access', () => {
    const d = devnet();
    delete d.access;
    expect(checkSolanaAccess(d)).toEqual([]);
    expect(servedSolanaAccess(d)).toBeUndefined();
    expect(servedSolanaEntries([d], 'base-sepolia')[0].access).toBeUndefined();
  });

  it('refuses another cash, the collateral gateway and the vault program', () => {
    const mint = devnet();
    access(mint).cashMint = mint.tokens.TSLAx.mint;
    expect(checkSolanaAccess(mint).join()).toMatch(/is not USDC on solana-devnet/);

    const gw = devnet();
    access(gw).home.gateway = gw.home.gateway;
    expect(checkSolanaAccess(gw).join()).toMatch(/needs its own gateway/);

    const cash = devnet();
    access(cash).home.cash = cash.home.engine;
    expect(checkSolanaAccess(cash).join()).toMatch(/is not the cash of base-sepolia/);

    const program = devnet();
    access(program).program = program.solana.program;
    expect(checkSolanaAccess(program).join()).toMatch(/is the collateral vault/);

    const hub = devnet();
    access(hub).home.hub = 'nothing';
    expect(checkSolanaAccess(hub)).toEqual(['access home hub is not an address']);
    expect(servedSolanaAccess(hub)).toBeUndefined();
  });

  it('is served with the entry of its home chain only', () => {
    const d = devnet();
    const [entry] = servedSolanaEntries([d], 'base-sepolia');
    expect(entry.program).toBe(d.solana.program);
    expect(entry.access).toMatchObject({
      chain: 'solana-devnet',
      program: access(d).program,
      hub: access(d).home.hub,
      gateway: access(d).home.gateway,
      cashDecimals: 6,
      routeFee: '100000',
    });
    expect(servedSolanaEntries([d], 'robinhood-testnet')).toEqual([]);
  });
});

describe('one program for several home chains', () => {
  it('serves each home chain its own hub and inbox; only the first has a route to Solana', () => {
    const d = devnet();
    const base = servedSolanaAccessFor([d], 'base-sepolia');
    const bnb = servedSolanaAccessFor([d], 'bnb-testnet');
    const rh = servedSolanaAccessFor([d], 'robinhood-testnet');
    expect([base.length, bnb.length, rh.length]).toEqual([1, 1, 1]);
    expect(base[0].hub).toBe(access(d).home.hub);
    expect(base[0].route).toBe(access(d).home.route);
    expect(bnb[0].hub).toBe(access(d).homes!['bnb-testnet'].hub);
    expect(bnb[0].inbox).toBe(access(d).homes!['bnb-testnet'].inbox);
    expect(bnb[0].route).toBe('');
    expect(new Set([base[0].inbox, bnb[0].inbox, rh[0].inbox]).size).toBe(3);
    expect(new Set([base[0].hub, bnb[0].hub, rh[0].hub]).size).toBe(3);
    // The program, its money and its state are shared.
    expect([bnb[0].program, bnb[0].vault, bnb[0].state]).toEqual([base[0].program, base[0].vault, base[0].state]);
    expect(bnb[0].firstHomeSelector).toBe(base[0].homeSelector);
  });

  it('the first home keeps its addresses: its tag is empty, another home is tagged by its selector', () => {
    const d = devnet();
    const [base] = servedSolanaAccessFor([d], 'base-sepolia');
    const [bnb] = servedSolanaAccessFor([d], 'bnb-testnet');
    expect(accessHomeTag(base)).toHaveLength(0);
    expect(Array.from(accessHomeTag(bnb))).toEqual(Array.from(u64(BigInt(bnb.homeSelector))));
  });

  it('a subscription belongs to one home; one from before several homes belongs to the first', () => {
    const d = devnet();
    const [base] = servedSolanaAccessFor([d], 'base-sepolia');
    const [bnb] = servedSolanaAccessFor([d], 'bnb-testnet');
    const head = cat(
      disc,
      new Uint8Array(32).fill(1),
      accessPidBytes(7),
      wallet,
      u64(2n),
      u64(2_000_000n),
      Uint8Array.of(1),
    );
    const old = decodeAccessSub(head)!;
    const now = decodeAccessSub(cat(head, u64(1_800_000_000n), u64(BigInt(bnb.homeSelector))))!;
    expect(head).toHaveLength(ACCESS_SUB_SIZE_V1);
    expect([old.home, old.askedAt]).toEqual([0n, 0]);
    expect([accessSubIsOf(old, base), accessSubIsOf(old, bnb)]).toEqual([true, false]);
    expect([now.home.toString(), now.askedAt]).toEqual([bnb.homeSelector, 1_800_000_000]);
    expect([accessSubIsOf(now, base), accessSubIsOf(now, bnb)]).toEqual([false, true]);
  });

  it('refuses a home that is not a note chain or has no inbox', () => {
    const d = devnet();
    access(d).homes!['somewhere'] = { ...access(d).homes!['bnb-testnet'] };
    access(d).homes!['bnb-testnet'] = { ...access(d).homes!['bnb-testnet'], inbox: 'x' };
    const e = checkSolanaAccess(d).join('; ');
    expect(e).toContain('somewhere is not a note chain');
    expect(e).toContain('bnb-testnet inbox is not a Solana address');
  });
});

describe('notes_access accounts', () => {
  it('a note id is 32 bytes, big-endian', () => {
    const b = accessPidBytes(258n);
    expect(b.length).toBe(32);
    expect([b[29], b[30], b[31]]).toEqual([0, 1, 2]);
    expect(() => accessPidBytes(-1)).toThrow();
    expect(accessHolder(WALLET)).toBe(solanaToBytes32(WALLET));
  });

  it('decodes a note and counts what is left', () => {
    const d = cat(
      disc,
      accessPidBytes(7),
      u64(1_000_000n),
      u64(100n),
      u64(2_000n),
      u64(30n),
      u64(5n),
      u64(30_000_000n),
    );
    const n = decodeAccessNote(d)!;
    expect(n).toEqual({
      pid: 7n,
      price: 1_000_000n,
      cap: 100n,
      closesAt: 2000,
      sold: 30n,
      pending: 5n,
      proceeds: 30_000_000n,
    });
    expect(accessUnitsLeft(n, 1999)).toBe(65n);
    expect(accessUnitsLeft(n, 2001)).toBe(0n);
    expect(accessUnitsLeft({ ...n, sold: 95n }, 0)).toBe(0n);
    expect(decodeAccessNote(d.subarray(0, 80))).toBeNull();
  });

  it('decodes a subscription and a position', () => {
    const id = new Uint8Array(32).fill(0xab);
    id.set(u64(3n).reverse(), 24);
    const sub = decodeAccessSub(cat(disc, id, accessPidBytes(7), wallet, u64(4n), u64(4_000_000n), Uint8Array.of(1)))!;
    expect(sub).toMatchObject({ pid: 7n, holder: WALLET, units: 4n, cash: 4_000_000n, status: 'pending' });
    expect(accessNonceOf(sub.id)).toBe(3n);
    expect(decodeAccessSub(cat(disc, id, accessPidBytes(7), wallet, u64(4n), u64(1n), Uint8Array.of(9)))).toBeNull();
    expect(decodeAccessPosition(cat(disc, accessPidBytes(7), wallet, u64(4n)))).toEqual({
      pid: 7n,
      holder: WALLET,
      units: 4n,
    });
  });

  it('decodes the inbox: an OPEN applied, a CONFIRMED waiting, a PROCEEDS with its recipient', () => {
    const entry = (kind: number, account: Uint8Array, amount: bigint, a: bigint, b: bigint, done: number) =>
      cat(
        Uint8Array.of(kind),
        new Uint8Array(32).fill(kind),
        account,
        accessPidBytes(7),
        u64(amount),
        u64(a),
        u64(b),
        Uint8Array.of(done),
      );
    const none = new Uint8Array(32);
    const d = cat(
      disc,
      Uint8Array.of(0),
      u64(3n),
      Uint8Array.of(3, 0, 0, 0),
      entry(16, none, 1_000_000n, 100n, 2000n, 1),
      entry(17, wallet, 4n, 0n, 0n, 0),
      entry(18, wallet, 4_000_000n, 0n, 0n, 0),
    );
    const inbox = decodeAccessInbox(d);
    expect(inbox.map((e) => [e.index, e.kind, e.done])).toEqual([
      [0, 'open', true],
      [1, 'confirmed', false],
      [2, 'proceeds', false],
    ]);
    expect(inbox[0]).toMatchObject({ account: null, pid: 7n, amount: 1_000_000n, a: 100n, b: 2000n });
    expect(inbox[2].account).toBe(WALLET);
    expect(decodeAccessInbox(d.subarray(0, 10))).toEqual([]);
  });

  it('a claim on Solana pays the amount less the route fee, or nothing it cannot cover', () => {
    expect(accessClaimNet(375_000n, 100_000n)).toBe(275_000n);
    expect(accessClaimNet(100_000n, 100_000n)).toBeNull();
  });

  it('shares what the note paid the hub since, and counts a receipt only once while it waits in the engine', () => {
    // Cash (6 decimals): 0.075 counted, and 1/4 of 2.0000000000 still in the engine.
    expect(accessOwed({ owed: 75_000n, ledger: 20_000_000_000n, decimals: 6, units: 3n, hubUnits: 12n })).toBe(
      575_000n,
    );
    // A receipt (8 decimals): 0.00757295 TSLAx in the engine, none counted yet: all of it is the 3 units' share.
    const r = { owed: 0n, ledger: 75_729_588n, decimals: 8, units: 3n, hubUnits: 3n, receipt: true };
    expect(accessOwed(r)).toBe(757_295n);
    // Once the hub has counted it (heldInKind), it is in `owed` and not added again.
    expect(accessOwed({ ...r, owed: 757_295n, held: 757_295n })).toBe(757_295n);
    expect(accessOwed({ ...r, ledger: -5n })).toBe(0n);
    // 18 decimals: the ledger pays multiples of 1e8 base units.
    expect(accessReleasable(1_234_567_890_123_456_789n, 18)).toBe(1_234_567_890_100_000_000n);
    expect(accessReleasable(757_295n, 8)).toBe(757_295n);
  });
});

describe('the hub bot', () => {
  it('flushes from the hub balance, tops it up when short, or leaves it', async () => {
    const { planHubFlush } = await import('../src');
    expect(planHubFlush({ pending: 0n, pool: 5n, nextFee: 1n })).toBeNull();
    expect(planHubFlush({ pending: 2n, pool: 1000n, nextFee: 100n })).toEqual({ items: 2, value: 0n });
    expect(planHubFlush({ pending: 2n, pool: 50n, nextFee: 100n })).toEqual({ items: 2, value: 170n });
    expect(planHubFlush({ pending: 20n, pool: 0n, nextFee: 10n })).toEqual({ items: 8, value: 88n });
    expect(planHubFlush({ pending: 2n, pool: 50n, nextFee: 100n }, { fund: false })).toBeNull();
    expect(planHubFlush({ pending: 3n, pool: 250n, nextFee: 100n }, { fund: false })).toEqual({ items: 2, value: 0n });
  });

  it('lends the float again from the note, in order, as far as the cash goes', async () => {
    const { planHubFloat } = await import('../src');
    const waiting = [
      { id: 'a', units: 10n },
      { id: 'b', units: 5n },
      { id: 'c', units: 100n },
    ];
    const p = 1_000_000n;
    // Nothing waits: nothing moves.
    expect(planHubFloat({ waiting: [], unitPrice: p, float: 0n, inNote: 9n * p, inWallet: 0n })).toEqual({
      withdraw: 0n,
      fund: 0n,
      retry: [],
    });
    // The float covers the first already: only a retry.
    expect(
      planHubFloat({ waiting: waiting.slice(0, 1), unitPrice: p, float: 10n * p, inNote: 0n, inWallet: 0n }),
    ).toEqual({
      withdraw: 0n,
      fund: 0n,
      retry: ['a'],
    });
    // The wallet first, the note's cash for the rest; the third does not fit and waits.
    expect(planHubFloat({ waiting, unitPrice: p, float: 2n * p, inNote: 20n * p, inWallet: 3n * p })).toEqual({
      withdraw: 10n * p,
      fund: 13n * p,
      retry: ['a', 'b'],
    });
    // Not even the first: nothing.
    expect(planHubFloat({ waiting, unitPrice: p, float: 0n, inNote: 4n * p, inWallet: 5n * p }).retry).toEqual([]);
  });
});
