/**
 * The monitor's HTTP API, the same on the notes.markets Worker and on the local server.
 *
 *   GET /api/monitor                     every monitored token with its flags
 *        ?position=10000                 the sale to size liquidity against, USD
 *        &impact=2                       the estimated loss, percent, above which liquidity is thin
 *        &top10=80                       the top-ten share, percent, at which ownership is concentrated
 *   GET /api/monitor/token/<mint>        one token: all its pools (CoinGecko), and the mint's controls and the main
 *                                        pool's stock-token holdings read from Solana
 */
import { assess, DEFAULTS, type Thresholds, type Token, type TopPool } from './assess';
import type { CoinGecko } from './coingecko';
import { mintControls, poolInventory, rpcOf, type MintControls, type PoolInventory } from './solana';
import { load, save, spend, SCHEDULE, type Schedule, type State, type Storage } from './snapshot';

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

export function listing(s: State, now: number, th: Thresholds, sched: Schedule) {
  const tokens = Object.values(s.tokens)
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

interface Detail {
  at: number;
  pools: TopPool[] | null;
  poolsError: string | null;
  solana: { controls: MintControls | null; inventory: PoolInventory | null; error: string | null; rpc: string };
}

async function detail(d: Deps, t: Token, now: number): Promise<Detail> {
  const key = `detail:${t.mint}`;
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
    // Count the call on the freshest state and store it at once, so the refresh loop's own writes are not undone.
    const fresh = await load(d.store);
    if (!spend(fresh, now, sched)) poolsError = 'The day’s CoinGecko call budget is spent; the pool list is back tomorrow (UTC).';
    else {
      await save(d.store, fresh);
      try {
        pools = await d.cg.tokenPools(t.mint);
      } catch (e) {
        poolsError = e instanceof Error ? e.message : String(e);
      }
    }
  }
  const rpc = rpcOf(d.solanaRpc, d.fetch);
  const solana: Detail['solana'] = { controls: null, inventory: null, error: null, rpc: new URL(d.solanaRpc).host };
  try {
    solana.controls = await mintControls(rpc, t.mint);
    const main = pools?.[0]?.address ?? t.onchain?.topPool?.address;
    if (main) solana.inventory = await poolInventory(rpc, main, t.mint);
  } catch (e) {
    solana.error = e instanceof Error ? e.message : String(e);
  }
  const out: Detail = { at: now, pools, poolsError, solana };
  // Keep only complete answers, so a failed read is tried again on the next request.
  if (pools && solana.controls && !solana.error) await d.store.put(key, JSON.stringify(out));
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
  if (url.pathname === '/api/monitor') return json(listing(s, now, th, sched));
  const m = url.pathname.match(/^\/api\/monitor\/token\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
  if (!m) return json({ error: 'Not found' }, 404);
  const t = s.tokens[m[1]!];
  if (!t) return json({ error: 'This mint is not one of the monitored stock tokens.' }, 404);
  const extra = await detail(d, t, now);
  return json({ asOf: now, thresholds: th, token: { ...t, assessment: assess(t, now, th) }, ...extra }, 200, 60);
}
