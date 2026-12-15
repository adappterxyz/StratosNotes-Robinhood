/**
 * The monitor's stored state and the loop that keeps it fresh within a CoinGecko call budget.
 *
 * A Demo key allows about 10,000 calls a month, so the monitor spends a fixed number a day (300 by default) in this
 * order: the category lists and quotes, then pool figures for every token (30 addresses a call, one network at a
 * time), then holder snapshots one token at a time, most liquid first. A token with no usable market is re-read less
 * often than one with a market, which is what keeps several thousand deployments inside the budget. Whatever it has
 * not reached yet is reported as not checked.
 *
 * Storage: one record for the counters and the coins' images and addresses (`mon:meta`), and one per network
 * (`mon:net:<network>`), so no record grows past what D1 stores in a row. The record of the Solana-only monitor
 * (`state`) is read once and carried over.
 */
import { CATEGORIES, CgError, MULTI, NETWORK, classOf, type CoinGecko } from './coingecko';
import { keyOf, networkOf, type AssetClass, type Token } from './assess';

export interface Storage {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface State {
  /** Every monitored deployment, by `<network>:<address>` (assess.keyOf). */
  tokens: Record<string, Token>;
  /** Each monitored coin's addresses on the covered networks, as CoinGecko last listed them. */
  addresses: Record<string, Record<string, string>>;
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
  /** Pool figures of a token that had a usable market when last read. */
  poolsEverySec: number;
  /** Pool figures of a token that had none (most deployments): re-read rarely. */
  idlePoolsEverySec: number;
  holdersEverySec: number;
  /** Holder snapshots are read only for tokens with at least this much in pools, USD. */
  holdersMinReserveUsd: number;
}

export const SCHEDULE: Schedule = {
  dailyCalls: 300,
  quotesEverySec: 6 * 3_600,
  poolsEverySec: 6 * 3_600,
  idlePoolsEverySec: 3 * 86_400,
  holdersEverySec: 7 * 86_400,
  holdersMinReserveUsd: 1_000,
};

/** Pages of 250 read per category at most. */
const MAX_PAGES = 8;
/** Calls kept back for a discovery pass, which is not started unless it can finish: a page per category, room for
 * the long categories' further pages, and the address list. */
export const DISCOVERY_CALLS = CATEGORIES.length + 10;
/** Networks read first when much is due at once: those notes.markets runs on, then the large ones. */
const ORDER = ['solana', 'robinhood', 'bsc', 'base', 'eth', 'arbitrum', 'stellar', 'arc'];

const META = 'mon:meta';
const NET = (n: string) => `mon:net:${n}`;
const LEGACY = 'state';

export const emptyState = (): State => ({
  tokens: {},
  addresses: {},
  discoveredAt: 0,
  day: '',
  calls: 0,
  lastError: null,
});
export const dayOf = (now: number) => new Date(now * 1000).toISOString().slice(0, 10);

interface Meta {
  v: 2;
  networks: string[];
  images: Record<string, string | null>;
  addresses: State['addresses'];
  discoveredAt: number;
  day: string;
  calls: number;
  lastError: State['lastError'];
}

export async function load(store: Storage): Promise<State> {
  const raw = await store.get(META);
  if (!raw) {
    // The Solana-only monitor kept everything in one record, keyed by mint.
    const legacy = await store.get(LEGACY);
    if (!legacy) return emptyState();
    const old = JSON.parse(legacy) as Omit<State, 'addresses'>;
    const s: State = { ...emptyState(), ...old, tokens: {}, addresses: {} };
    for (const t of Object.values(old.tokens ?? {})) {
      const token: Token = { ...t, network: NETWORK, classes: t.classes ?? ['stocks'] };
      s.tokens[keyOf(token)] = token;
    }
    // Discover again at once, addresses included: the old lists had only Solana and stocks. Tokens already read keep
    // their pool and holder figures, matched by network and address.
    s.discoveredAt = 0;
    return s;
  }
  const m = JSON.parse(raw) as Meta;
  const s: State = {
    tokens: {},
    addresses: m.addresses ?? {},
    discoveredAt: m.discoveredAt,
    day: m.day,
    calls: m.calls,
    lastError: m.lastError,
  };
  const shards = await Promise.all(m.networks.map(async (n) => [n, await store.get(NET(n))] as const));
  for (const [network, body] of shards) {
    if (!body) continue;
    for (const t of Object.values(JSON.parse(body) as Record<string, Token>)) {
      const token: Token = { ...t, network, image: m.images[t.id] ?? null };
      s.tokens[keyOf(token)] = token;
    }
  }
  return s;
}

/** The counters only: what a request that spends a call needs, without the tokens. */
export async function loadCounters(store: Storage): Promise<Pick<State, 'day' | 'calls'>> {
  const raw = (await store.get(META)) ?? (await store.get(LEGACY));
  if (!raw) return { day: '', calls: 0 };
  const m = JSON.parse(raw) as { day?: string; calls?: number };
  return { day: m.day ?? '', calls: m.calls ?? 0 };
}

/**
 * Store the state. `networks`: only these networks' tokens changed (the counters, images and addresses are always
 * written); all of them when absent.
 */
export async function save(store: Storage, s: State, networks?: Iterable<string>): Promise<void> {
  const byNet = new Map<string, Record<string, Token>>();
  const images: Record<string, string | null> = {};
  for (const t of Object.values(s.tokens)) {
    const n = networkOf(t);
    if (!byNet.has(n)) byNet.set(n, {});
    // The image is per coin: kept once, in the meta record.
    const { image, network: _n, ...rest } = t;
    images[t.id] = image;
    byNet.get(n)![t.mint] = rest as Token;
  }
  const write = networks ? new Set(networks) : new Set(byNet.keys());
  for (const n of write) await store.put(NET(n), JSON.stringify(byNet.get(n) ?? {}));
  const meta: Meta = {
    v: 2,
    networks: [...byNet.keys()].sort(),
    images,
    addresses: s.addresses,
    discoveredAt: s.discoveredAt,
    day: s.day,
    calls: s.calls,
    lastError: s.lastError,
  };
  await store.put(META, JSON.stringify(meta));
}

/** Count one call against the day's budget; false when the budget is spent. */
export function spend(s: Pick<State, 'day' | 'calls'>, now: number, sched: Schedule, n = 1): boolean {
  const day = dayOf(now);
  if (s.day !== day) {
    s.day = day;
    s.calls = 0;
  }
  if (s.calls + n > sched.dailyCalls) return false;
  s.calls += n;
  return true;
}

/** Count one call made outside the refresh loop (the token view) on the stored counters at once. */
export async function spendStored(store: Storage, now: number, sched: Schedule): Promise<boolean> {
  const raw = await store.get(META);
  if (!raw) {
    const s = await load(store);
    if (!spend(s, now, sched)) return false;
    await save(store, s);
    return true;
  }
  const m = JSON.parse(raw) as Meta;
  if (!spend(m, now, sched)) return false;
  await store.put(META, JSON.stringify(m));
  return true;
}

export interface TickResult {
  calls: number;
  did: string[];
  /** Networks whose tokens changed (for `save`). */
  touched: string[];
  error?: string;
}

/** When a token's pool figures are due again. */
const poolsDueAt = (t: Token, sched: Schedule) =>
  t.onchain
    ? t.onchain.at +
      (t.onchain.reserveUsd >= sched.holdersMinReserveUsd ? sched.poolsEverySec : sched.idlePoolsEverySec)
    : 0;
const rank = (n: string) => {
  const i = ORDER.indexOf(n);
  return i < 0 ? ORDER.length : i;
};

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
  const out: TickResult = { calls: 0, did: [], touched: [] };
  const touched = new Set<string>();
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
      for (const t of Object.values(s.tokens)) touched.add(networkOf(t));
      out.did.push(`quotes for ${used} tokens`);
    }

    const due = Object.values(s.tokens)
      .filter((t) => now >= poolsDueAt(t, sched))
      .sort((a, b) => poolsDueAt(a, sched) - poolsDueAt(b, sched) || rank(networkOf(a)) - rank(networkOf(b)));
    const taken = new Set<Token>();
    for (const first of due) {
      if (taken.has(first)) continue;
      const network = networkOf(first);
      const batch = due.filter((t) => !taken.has(t) && networkOf(t) === network).slice(0, MULTI);
      if (!can()) break;
      for (const t of batch) taken.add(t);
      const got = await cg.pools(
        batch.map((t) => t.mint),
        now,
        network,
      );
      for (const t of batch) {
        t.onchain = got.get(t.mint) ?? { price: null, reserveUsd: 0, volume24h: 0, topPool: null, at: now };
        // The onchain symbol keeps the issuer's casing (TSLAx); the market list lower-cases it.
        if (t.onchain.symbol) t.symbol = t.onchain.symbol;
      }
      touched.add(network);
      out.did.push(`pools for ${batch.length} tokens on ${network}`);
    }

    const dueHolders = Object.values(s.tokens)
      .filter(
        (t) =>
          t.onchain &&
          t.onchain.reserveUsd >= sched.holdersMinReserveUsd &&
          (!t.holders || now - t.holders.at >= sched.holdersEverySec),
      )
      .sort(
        (a, b) =>
          (a.holders?.at ?? 0) - (b.holders?.at ?? 0) || (b.onchain?.reserveUsd ?? 0) - (a.onchain?.reserveUsd ?? 0),
      );
    let n = 0;
    for (const t of dueHolders) {
      if (!can()) break;
      t.holders = await cg.holders(t.mint, now, networkOf(t));
      touched.add(networkOf(t));
      n++;
    }
    if (n) out.did.push(`holders for ${n} tokens`);
    if (out.calls) s.lastError = null;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    s.lastError = { at: now, message };
    out.error = message;
    if (!(e instanceof CgError)) throw e;
  } finally {
    out.touched = [...touched];
  }
  return out;
}

/**
 * Read the category lists (quotes and classes) and, when a coin is new, every coin's addresses; keep one token per
 * coin and covered network. Returns how many tokens.
 */
async function discover(s: State, cg: CoinGecko, now: number, count: (n: number) => void): Promise<number> {
  type Row = Awaited<ReturnType<CoinGecko['markets']>>[number];
  const coins = new Map<string, { row: Row; classes: Set<AssetClass> }>();
  for (const category of CATEGORIES) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      count(1);
      const rows = await cg.markets(category, page);
      for (const r of rows) {
        const c = coins.get(r.id) ?? { row: r, classes: new Set<AssetClass>() };
        c.classes.add(classOf(category));
        coins.set(r.id, c);
      }
      if (rows.length < 250) break;
    }
  }
  if ([...coins.keys()].some((id) => !s.addresses[id])) {
    count(1);
    const all = await cg.addresses();
    s.addresses = {};
    for (const id of coins.keys()) {
      const on = all.get(id);
      if (on) s.addresses[id] = on;
    }
  }
  const next: Record<string, Token> = {};
  for (const [id, { row: c, classes }] of coins) {
    for (const [network, address] of Object.entries(s.addresses[id] ?? {})) {
      const key = `${network}:${address}`;
      const old = s.tokens[key];
      next[key] = {
        id: c.id,
        symbol: old && old.symbol.toLowerCase() === c.symbol.toLowerCase() ? old.symbol : c.symbol.toUpperCase(),
        name: c.name,
        image: c.image,
        network,
        mint: address,
        classes: (['stocks', 'etfs', 'commodities', 'treasuries'] as const).filter((k) => classes.has(k)),
        quote: c.quote,
        quoteAt: now,
        onchain: old?.onchain ?? null,
        holders: old?.holders ?? null,
      };
    }
  }
  s.tokens = next;
  s.discoveredAt = now;
  return Object.keys(next).length;
}
