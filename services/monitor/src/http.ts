/**
 * The monitor's HTTP API, the same on the notes.markets Worker and on the local server.
 *
 *   GET /api/monitor                     the stock tokens on Solana with their flags (the monitor's first scope; the
 *                                        page at /monitor/ reads this)
 *        ?position=10000                 the sale to size liquidity against, USD
 *        &impact=2                       the estimated loss, percent, above which liquidity is thin
 *        &top10=80                       the top-ten share, percent, at which ownership is concentrated
 *   GET /api/monitor?scope=all           every covered chain and asset class, one compact row per token, and counts
 *        &network=bsc,base               only these networks (CoinGecko onchain ids; implies scope=all)
 *        &covered=1                    only the tokens notes.markets notes use (covered.ts; implies scope=all)
 *        &class=stocks,etfs              only these classes: stocks, etfs, commodities, treasuries (implies scope=all)
 *        &market=1                       only tokens whose pools hold at least the usable minimum
 *   GET /api/monitor/token/<mint>        one Solana token: all its pools (CoinGecko), the mint's controls and the
 *                                        main pool's holdings read from Solana
 *   GET /api/monitor/token/<network>/<address>
 *                                        one token on any covered network: all its pools; on Solana also the above
 */
import {
  assess,
  classesOf,
  DEFAULTS,
  keyOf,
  networkName,
  networkOf,
  NETWORK_NAMES,
  type AssetClass,
  type Thresholds,
  type Token,
  type TopPool,
} from './assess';
import type { CoinGecko } from './coingecko';
import { mintControls, poolInventory, rpcOf, type MintControls, type PoolInventory } from './solana';
import { load, spendStored, SCHEDULE, type Schedule, type State, type Storage } from './snapshot';
import { usesOf } from './covered';

export interface Deps {
  store: Storage;
  cg: CoinGecko | null;
  solanaRpc: string;
  schedule?: Schedule;
  now?: () => number;
  fetch?: typeof fetch;
}

const DETAIL_TTL = 30 * 60;

const json = (body: unknown, status = 200, maxAge = 30) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': status === 200 ? `public, max-age=${maxAge}` : 'no-store',
      'access-control-allow-origin': '*',
    },
  });

function thresholds(q: URLSearchParams): Thresholds {
  const pick = (name: string, def: number, lo: number, hi: number) => {
    const v = Number(q.get(name));
    return q.has(name) && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def;
  };
  return {
    ...DEFAULTS,
    positionUsd: pick('position', DEFAULTS.positionUsd, 100, 100_000_000),
    maxImpactPct: pick('impact', DEFAULTS.maxImpactPct, 0.1, 50),
    maxTop10Pct: pick('top10', DEFAULTS.maxTop10Pct, 10, 100),
  };
}

const CLASS_IDS: AssetClass[] = ['stocks', 'etfs', 'commodities', 'treasuries'];

/** The first scope, which `GET /api/monitor` keeps answering as before: stock tokens on Solana. */
export function listing(s: State, now: number, th: Thresholds, sched: Schedule) {
  const tokens = Object.values(s.tokens)
    .filter((t) => networkOf(t) === 'solana' && classesOf(t).includes('stocks'))
    .map((t) => ({ ...t, assessment: assess(t, now, th) }))
    .sort((a, b) => (b.onchain?.reserveUsd ?? -1) - (a.onchain?.reserveUsd ?? -1) || a.symbol.localeCompare(b.symbol));
  const count = (f: (t: (typeof tokens)[number]) => boolean) => tokens.filter(f).length;
  return {
    asOf: now,
    source: 'CoinGecko API: quotes, Solana pool data and holder snapshots. Solana RPC in the token view.',
    thresholds: th,
    coverage: {
      tokens: tokens.length,
      poolsRead: count((t) => !!t.onchain),
      holdersRead: count((t) => !!t.holders),
      flagged: count((t) => t.assessment.status === 'flagged'),
      unknown: count((t) => t.assessment.status === 'unknown'),
      none: count((t) => t.assessment.status === 'none'),
      quotesReadAt: s.discoveredAt || null,
    },
    budget: { day: s.day, used: s.calls, limit: sched.dailyCalls },
    lastError: s.lastError,
    tokens,
  };
}

export interface Filter {
  networks: string[] | null;
  classes: AssetClass[] | null;
  /** Only tokens with a usable market (pools at or above the minimum). */
  market: boolean;
  /** Only the tokens notes.markets notes use (covered.ts). */
  covered?: boolean;
}

/** Every covered chain and class: one compact row per token, and counts by network and class before the filter. */
export function listingAll(s: State, now: number, th: Thresholds, sched: Schedule, f: Filter) {
  const all = Object.values(s.tokens)
    .filter((t) => !f.covered || usesOf(networkOf(t), t.mint))
    .map((t) => ({ t, a: assess(t, now, th) }));
  const withMarket = (t: Token) => (t.onchain?.reserveUsd ?? 0) >= th.minReserveUsd;
  const byNetwork: Record<string, { name: string; tokens: number; read: number; market: number; flagged: number }> = {};
  const byClass: Record<string, { tokens: number; market: number; flagged: number }> = {};
  for (const { t, a } of all) {
    const n = networkOf(t);
    const bn = (byNetwork[n] ??= { name: networkName(n), tokens: 0, read: 0, market: 0, flagged: 0 });
    bn.tokens++;
    if (t.onchain) bn.read++;
    if (withMarket(t)) bn.market++;
    if (a.status === 'flagged' && withMarket(t)) bn.flagged++;
    for (const c of classesOf(t)) {
      const bc = (byClass[c] ??= { tokens: 0, market: 0, flagged: 0 });
      bc.tokens++;
      if (withMarket(t)) bc.market++;
      if (a.status === 'flagged' && withMarket(t)) bc.flagged++;
    }
  }
  const rows = all
    .filter(
      ({ t }) =>
        (!f.networks || f.networks.includes(networkOf(t))) &&
        (!f.classes || classesOf(t).some((c) => f.classes!.includes(c))) &&
        (!f.market || withMarket(t)),
    )
    .sort(
      (x, y) =>
        (y.t.onchain?.reserveUsd ?? -1) - (x.t.onchain?.reserveUsd ?? -1) || x.t.symbol.localeCompare(y.t.symbol),
    )
    .map(({ t, a }) => ({
      key: keyOf(t),
      id: t.id,
      symbol: t.symbol,
      name: t.name,
      image: t.image,
      network: networkOf(t),
      address: t.mint,
      classes: classesOf(t),
      uses: usesOf(networkOf(t), t.mint),
      price: t.quote.price,
      priceUpdatedAt: t.quote.updatedAt,
      marketCap: t.quote.marketCap,
      poolPrice: t.onchain?.price ?? null,
      reserveUsd: t.onchain ? t.onchain.reserveUsd : null,
      volume24h: t.onchain ? t.onchain.volume24h : null,
      trades24h: t.onchain?.topPool?.trades24h ?? null,
      mainPool: t.onchain?.topPool ? { name: t.onchain.topPool.name, dex: t.onchain.topPool.dex } : null,
      poolsReadAt: t.onchain?.at ?? null,
      holders: t.holders ? { count: t.holders.count, top10: t.holders.top10, at: t.holders.at } : null,
      status: a.status,
      flags: a.flags,
      gaps: a.gaps.map((g) => g.id),
      impactPct: a.impactPct,
      maxSaleUsd: a.maxSaleUsd === Infinity ? null : a.maxSaleUsd,
      gapPct: a.gapPct,
    }));
  return {
    asOf: now,
    source:
      'CoinGecko API: quotes and categories, onchain pool data and holder snapshots on each network. Solana RPC in the Solana token view.',
    thresholds: th,
    networks: NETWORK_NAMES,
    classes: CLASS_IDS,
    coverage: {
      tokens: all.length,
      coins: new Set(all.map(({ t }) => t.id)).size,
      poolsRead: all.filter(({ t }) => !!t.onchain).length,
      market: all.filter(({ t }) => withMarket(t)).length,
      holdersRead: all.filter(({ t }) => !!t.holders).length,
      quotesReadAt: s.discoveredAt || null,
      byNetwork,
      byClass,
    },
    budget: { day: s.day, used: s.calls, limit: sched.dailyCalls },
    lastError: s.lastError,
    count: rows.length,
    tokens: rows,
  };
}

function filterOf(q: URLSearchParams): Filter | null {
  const list = (name: string) =>
    q.get(name)
      ? q
          .get(name)!
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
      : null;
  const networks = list('network');
  const classes = list('class')?.filter((c): c is AssetClass => (CLASS_IDS as string[]).includes(c)) ?? null;
  const market = q.get('market') === '1';
  const covered = q.get('covered') === '1';
  if (q.get('scope') !== 'all' && !networks && !classes && !market && !covered) return null;
  return { networks, classes: classes?.length ? classes : null, market, covered };
}

interface Detail {
  at: number;
  pools: TopPool[] | null;
  poolsError: string | null;
  /** Read from Solana itself; null on other networks. */
  solana: { controls: MintControls | null; inventory: PoolInventory | null; error: string | null; rpc: string } | null;
}

async function detail(d: Deps, t: Token, now: number): Promise<Detail> {
  const network = networkOf(t);
  const key = network === 'solana' ? `detail:${t.mint}` : `detail:${keyOf(t)}`;
  const cached = await d.store.get(key);
  if (cached) {
    const c = JSON.parse(cached) as Detail;
    if (now - c.at < DETAIL_TTL) return c;
  }
  const sched = d.schedule ?? SCHEDULE;
  let pools: TopPool[] | null = null;
  let poolsError: string | null = null;
  if (!d.cg) poolsError = 'No CoinGecko key is configured.';
  else {
    // Count the call on the stored counters at once, so the refresh loop's own writes are not undone.
    if (!(await spendStored(d.store, now, sched)))
      poolsError = 'The day’s CoinGecko call budget is spent; the pool list is back tomorrow (UTC).';
    else {
      try {
        pools = await d.cg.tokenPools(t.mint, network);
      } catch (e) {
        poolsError = e instanceof Error ? e.message : String(e);
      }
    }
  }
  let solana: Detail['solana'] = null;
  if (network === 'solana') {
    const rpc = rpcOf(d.solanaRpc, d.fetch);
    solana = { controls: null, inventory: null, error: null, rpc: new URL(d.solanaRpc).host };
    try {
      solana.controls = await mintControls(rpc, t.mint);
      const main = pools?.[0]?.address ?? t.onchain?.topPool?.address;
      if (main) solana.inventory = await poolInventory(rpc, main, t.mint);
    } catch (e) {
      solana.error = e instanceof Error ? e.message : String(e);
    }
  }
  const out: Detail = { at: now, pools, poolsError, solana };
  // Keep only complete answers, so a failed read is tried again on the next request.
  if (pools && (!solana || (solana.controls && !solana.error))) await d.store.put(key, JSON.stringify(out));
  return out;
}

/** Answer a monitor request, or return null when the path is not the monitor's. */
export async function handle(req: Request, d: Deps): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname !== '/api/monitor' && !url.pathname.startsWith('/api/monitor/')) return null;
  if (req.method !== 'GET') return json({ error: 'GET only' }, 405);
  const now = d.now?.() ?? Math.floor(Date.now() / 1000);
  const sched = d.schedule ?? SCHEDULE;
  const s = await load(d.store);
  const th = thresholds(url.searchParams);
  if (url.pathname === '/api/monitor') {
    const f = filterOf(url.searchParams);
    return json(f ? listingAll(s, now, th, sched, f) : listing(s, now, th, sched));
  }
  const legacy = url.pathname.match(/^\/api\/monitor\/token\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
  const any = url.pathname.match(/^\/api\/monitor\/token\/([a-z0-9-]{2,40})\/([A-Za-z0-9:_.-]{3,120})$/);
  if (!legacy && !any) return json({ error: 'Not found' }, 404);
  const [network, address] = legacy ? ['solana', legacy[1]!] : [any![1]!, decodeURIComponent(any![2]!)];
  const t =
    s.tokens[`${network}:${address}`] ??
    Object.values(s.tokens).find((x) => networkOf(x) === network && x.mint.toLowerCase() === address.toLowerCase());
  if (!t) return json({ error: 'This token is not one of the monitored tokens.' }, 404);
  const extra = await detail(d, t, now);
  return json({ asOf: now, thresholds: th, token: { ...t, assessment: assess(t, now, th) }, ...extra }, 200, 60);
}
