/**
 * The monitor's stored state and the loop that keeps it fresh within a CoinGecko call budget.
 *
 * A Demo key allows about 10,000 calls a month, so the monitor spends a fixed number a day (300 by default) in this
 * order: the stock-token lists and quotes, then pool figures for every token (30 mints a call), then holder
 * snapshots one token at a time, most liquid first. Whatever it has not reached yet is reported as not checked.
 */
import { CATEGORIES, CgError, MULTI, type CoinGecko } from './coingecko';
import type { Token } from './assess';

export interface Storage {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface State {
  tokens: Record<string, Token>;
  /** When the lists and quotes were last read, unix seconds. */
  discoveredAt: number;
  /** UTC day of the call count below, `YYYY-MM-DD`. */
  day: string;
  calls: number;
  lastError: { at: number; message: string } | null;
}

export interface Schedule {
  dailyCalls: number;
  quotesEverySec: number;
  poolsEverySec: number;
  holdersEverySec: number;
  /** Holder snapshots are read only for tokens with at least this much in pools, USD. */
  holdersMinReserveUsd: number;
}

export const SCHEDULE: Schedule = {
  dailyCalls: 300,
  quotesEverySec: 3 * 3_600,
  poolsEverySec: 4 * 3_600,
  holdersEverySec: 4 * 86_400,
  holdersMinReserveUsd: 1_000,
};

const KEY = 'state';
/** Pages of 250 read per category at most. */
const MAX_PAGES = 8;
/** Calls kept back for a discovery pass, which is not started unless it can finish. */
const DISCOVERY_CALLS = MAX_PAGES + 2;

export const emptyState = (): State => ({ tokens: {}, discoveredAt: 0, day: '', calls: 0, lastError: null });
export const dayOf = (now: number) => new Date(now * 1000).toISOString().slice(0, 10);

export async function load(store: Storage): Promise<State> {
  const raw = await store.get(KEY);
  return raw ? ({ ...emptyState(), ...JSON.parse(raw) } as State) : emptyState();
}
export const save = (store: Storage, s: State) => store.put(KEY, JSON.stringify(s));

/** Count one call against the day's budget; false when the budget is spent. */
export function spend(s: State, now: number, sched: Schedule, n = 1): boolean {
  const day = dayOf(now);
  if (s.day !== day) {
    s.day = day;
    s.calls = 0;
  }
  if (s.calls + n > sched.dailyCalls) return false;
  s.calls += n;
  return true;
}

export interface TickResult {
  calls: number;
  did: string[];
  error?: string;
}

/**
 * Do up to `maxCalls` CoinGecko calls of the most overdue work. `cg` must not count calls itself: this does.
 * Safe to call every minute; it returns at once when nothing is due or the day's budget is spent.
 */
export async function tick(
  s: State,
  cg: CoinGecko,
  now: number,
  maxCalls: number,
  sched: Schedule = SCHEDULE,
): Promise<TickResult> {
  const out: TickResult = { calls: 0, did: [] };
  const can = (n = 1) => out.calls + n <= maxCalls && spend(s, now, sched, n) && ((out.calls += n), true);

  try {
    spend(s, now, sched, 0); // roll the day over before looking at what is left
    // A discovery pass is not started unless the call limit and the day's budget let it finish.
    if (
      now - s.discoveredAt >= sched.quotesEverySec &&
      maxCalls - out.calls >= DISCOVERY_CALLS &&
      s.calls + DISCOVERY_CALLS <= sched.dailyCalls
    ) {
      const used = await discover(s, cg, now, (n) => {
        s.calls += n;
        out.calls += n;
      });
      out.did.push(`quotes for ${used} tokens`);
    }

    const all = Object.values(s.tokens);
    const duePools = all
      .filter((t) => !t.onchain || now - t.onchain.at >= sched.poolsEverySec)
      .sort((a, b) => (a.onchain?.at ?? 0) - (b.onchain?.at ?? 0));
    for (let i = 0; i < duePools.length; i += MULTI) {
      if (!can()) break;
      const batch = duePools.slice(i, i + MULTI);
      const got = await cg.pools(
        batch.map((t) => t.mint),
        now,
      );
      for (const t of batch) {
        t.onchain = got.get(t.mint) ?? { price: null, reserveUsd: 0, volume24h: 0, topPool: null, at: now };
        // The onchain symbol keeps the issuer's casing (TSLAx); the market list lower-cases it.
        if (t.onchain.symbol) t.symbol = t.onchain.symbol;
      }
      out.did.push(`pools for ${batch.length} tokens`);
    }

    const dueHolders = all
      .filter(
        (t) =>
          t.onchain &&
          t.onchain.reserveUsd >= sched.holdersMinReserveUsd &&
          (!t.holders || now - t.holders.at >= sched.holdersEverySec),
      )
      .sort((a, b) => (a.holders?.at ?? 0) - (b.holders?.at ?? 0) || (b.onchain?.reserveUsd ?? 0) - (a.onchain?.reserveUsd ?? 0));
    let n = 0;
    for (const t of dueHolders) {
      if (!can()) break;
      t.holders = await cg.holders(t.mint, now);
      n++;
    }
    if (n) out.did.push(`holders for ${n} tokens`);
    if (out.calls) s.lastError = null;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    s.lastError = { at: now, message };
    out.error = message;
    if (!(e instanceof CgError)) throw e;
  }
  return out;
}

/** Read the category lists and each coin's Solana mint; keep the tokens that are on Solana. Returns how many. */
async function discover(s: State, cg: CoinGecko, now: number, count: (n: number) => void): Promise<number> {
  const coins = new Map<string, Awaited<ReturnType<CoinGecko['markets']>>[number]>();
  for (const category of CATEGORIES) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      count(1);
      const rows = await cg.markets(category, page);
      for (const r of rows) if (!coins.has(r.id)) coins.set(r.id, r);
      if (rows.length < 250) break;
    }
  }
  const known = new Map(Object.values(s.tokens).map((t) => [t.id, t.mint]));
  let mints = known;
  if ([...coins.keys()].some((id) => !known.has(id))) {
    count(1);
    mints = await cg.solanaMints();
  }
  const next: Record<string, Token> = {};
  for (const c of coins.values()) {
    const mint = mints.get(c.id);
    if (!mint) continue;
    const old = s.tokens[mint];
    next[mint] = {
      id: c.id,
      symbol: old && old.symbol.toLowerCase() === c.symbol.toLowerCase() ? old.symbol : c.symbol.toUpperCase(),
      name: c.name,
      image: c.image,
      mint,
      quote: c.quote,
      quoteAt: now,
      onchain: old?.onchain ?? null,
      holders: old?.holders ?? null,
    };
  }
  s.tokens = next;
  s.discoveredAt = now;
  return Object.keys(next).length;
}
