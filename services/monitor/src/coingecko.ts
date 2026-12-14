/**
 * The CoinGecko API calls the monitor makes. Every figure the monitor shows about a market comes from here.
 *
 *  - `/coins/markets?category=…`            discovery: the coins in CoinGecko's stock-token categories, with the
 *                                           quoted price, 24-hour volume and the time of the last update
 *  - `/coins/list?include_platform=true`    matching: each coin's Solana mint
 *  - `/onchain/networks/solana/tokens/multi/{mints}?include=top_pools`
 *                                           pool liquidity, pool price and trading in the main pool, 30 mints a call
 *  - `/onchain/networks/solana/tokens/{mint}/info`
 *                                           the holder snapshot and the mint's authorities
 *  - `/onchain/networks/solana/tokens/{mint}/pools`
 *                                           every pool of one token (the detail view)
 *
 * It works with a Demo key (api.coingecko.com) or a paid key (pro-api.coingecko.com). The key is only ever sent in
 * the request header.
 */
import type { Holders, Onchain, Quote, TopPool } from './assess';

export const CATEGORIES = ['tokenized-stock', 'xstocks-ecosystem'] as const;
export const NETWORK = 'solana';
/** Mints per call of the multi-token endpoint. */
export const MULTI = 30;

export interface CgOptions {
  apiKey: string;
  /** `demo` (default) or `pro`. */
  plan?: 'demo' | 'pro';
  fetch?: typeof fetch;
  /** Called once per request made, so the caller can keep to its budget. */
  onCall?: (path: string) => void;
}

export class CgError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    body: string,
  ) {
    super(`CoinGecko ${status} on ${path}: ${body.slice(0, 200)}`);
  }
}

export class CoinGecko {
  private readonly base: string;
  private readonly header: string;
  private readonly f: typeof fetch;
  constructor(private readonly o: CgOptions) {
    const pro = o.plan === 'pro';
    this.base = pro ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
    this.header = pro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';
    this.f = o.fetch ?? ((...a) => fetch(...a));
  }

  private async get<T>(path: string): Promise<T> {
    this.o.onCall?.(path);
    const res = await this.f(this.base + path, { headers: { [this.header]: this.o.apiKey, accept: 'application/json' } });
    const text = await res.text();
    if (!res.ok) throw new CgError(res.status, path, text);
    return JSON.parse(text) as T;
  }

  /** One page (up to 250) of a category's coins. An empty page means the category is exhausted. */
  async markets(category: string, page: number): Promise<MarketCoin[]> {
    const rows = await this.get<RawMarket[]>(
      `/coins/markets?vs_currency=usd&category=${encodeURIComponent(category)}&per_page=250&page=${page}`,
    );
    return rows.map((r) => ({
      id: r.id,
      symbol: r.symbol,
      name: r.name,
      image: r.image ?? null,
      quote: {
        price: num(r.current_price),
        volume24h: num(r.total_volume),
        marketCap: num(r.market_cap),
        updatedAt: time(r.last_updated),
      },
    }));
  }

  /** Coin id → Solana mint, for every coin CoinGecko lists on Solana. */
  async solanaMints(): Promise<Map<string, string>> {
    const rows = await this.get<{ id: string; platforms?: Record<string, string | null> }[]>(
      '/coins/list?include_platform=true',
    );
    const out = new Map<string, string>();
    for (const r of rows) {
      const mint = r.platforms?.[NETWORK];
      if (mint) out.set(r.id, mint);
    }
    return out;
  }

  /** Pool figures for up to `MULTI` mints. A mint CoinGecko has no pools for is absent from the result. */
  async pools(mints: string[], at: number): Promise<Map<string, Onchain>> {
    if (mints.length > MULTI) throw new Error(`at most ${MULTI} mints a call`);
    const d = await this.get<RawMulti>(`/onchain/networks/${NETWORK}/tokens/multi/${mints.join(',')}?include=top_pools`);
    const poolsById = new Map((d.included ?? []).filter((x) => x.type === 'pool').map((p) => [p.id, p]));
    const out = new Map<string, Onchain>();
    for (const t of d.data ?? []) {
      const a = t.attributes;
      const first = t.relationships?.top_pools?.data?.[0]?.id;
      const p = first ? poolsById.get(first) : undefined;
      out.set(a.address, {
        symbol: a.symbol || undefined,
        price: num(a.price_usd),
        reserveUsd: num(a.total_reserve_in_usd) ?? 0,
        volume24h: num(a.volume_usd?.h24) ?? 0,
        topPool: p ? pool(p) : null,
        at,
      });
    }
    return out;
  }

  /** Every pool CoinGecko tracks for one mint, largest first. */
  async tokenPools(mint: string): Promise<TopPool[]> {
    const d = await this.get<{ data?: RawPool[] }>(`/onchain/networks/${NETWORK}/tokens/${mint}/pools`);
    return (d.data ?? []).map(pool).sort((a, b) => b.reserveUsd - a.reserveUsd);
  }

  /** The holder snapshot of one mint. */
  async holders(mint: string, at: number): Promise<Holders> {
    const d = await this.get<{ data?: { attributes?: RawInfo } }>(`/onchain/networks/${NETWORK}/tokens/${mint}/info`);
    const a = d.data?.attributes ?? {};
    const dist = a.holders?.distribution_percentage ?? {};
    return {
      count: num(a.holders?.count),
      top10: num(dist.top_10),
      next10: num(dist['11_20']),
      next20: num(dist['21_40']),
      rest: num(dist.rest),
      mintAuthority: a.mint_authority ?? null,
      freezeAuthority: a.freeze_authority ?? null,
      updatedAt: time(a.holders?.last_updated),
      at,
    };
  }
}

export interface MarketCoin {
  id: string;
  symbol: string;
  name: string;
  image: string | null;
  quote: Quote;
}

function pool(p: RawPool): TopPool {
  const a = p.attributes;
  const tx = a.transactions?.h24;
  return {
    address: a.address,
    name: a.name,
    dex: p.relationships?.dex?.data?.id ?? '',
    reserveUsd: num(a.reserve_in_usd) ?? 0,
    volume24h: num(a.volume_usd?.h24) ?? 0,
    trades24h: (tx?.buys ?? 0) + (tx?.sells ?? 0),
    traders24h: tx?.unique_traders ?? 0,
    createdAt: time(a.pool_created_at),
  };
}

const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};
const time = (v: unknown): number | null => {
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

interface RawMarket {
  id: string;
  symbol: string;
  name: string;
  image?: string;
  current_price?: number | null;
  total_volume?: number | null;
  market_cap?: number | null;
  last_updated?: string | null;
}
interface RawPool {
  id: string;
  type: string;
  attributes: {
    address: string;
    name: string;
    pool_created_at?: string;
    reserve_in_usd?: string;
    volume_usd?: { h24?: string };
    transactions?: { h24?: { buys?: number; sells?: number; unique_traders?: number } };
  };
  relationships?: { dex?: { data?: { id?: string } } };
}
interface RawMulti {
  data?: {
    attributes: { address: string; symbol?: string; price_usd?: string | null; total_reserve_in_usd?: string; volume_usd?: { h24?: string } };
    relationships?: { top_pools?: { data?: { id: string }[] } };
  }[];
  included?: RawPool[];
}
interface RawInfo {
  holders?: { count?: number; distribution_percentage?: Record<string, string>; last_updated?: string };
  mint_authority?: string;
  freeze_authority?: string;
}
