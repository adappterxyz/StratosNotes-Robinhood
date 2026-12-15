/**
 * The CoinGecko API calls the monitor makes. Every figure the monitor shows about a market comes from here.
 *
 *  - `/coins/markets?category=…`            discovery: the coins in CoinGecko's categories for tokenized stocks,
 *                                           ETFs, commodities and treasuries (CLASSES), with the quoted price,
 *                                           24-hour volume and the time of the last update
 *  - `/coins/list?include_platform=true`    matching: each coin's address on every chain it is on (PLATFORMS)
 *  - `/onchain/networks/{network}/tokens/multi/{addresses}?include=top_pools`
 *                                           pool liquidity, pool price and trading in the main pool, 30 a call
 *  - `/onchain/networks/{network}/tokens/{address}/info`
 *                                           the holder snapshot (and on Solana the mint's authorities)
 *  - `/onchain/networks/{network}/tokens/{address}/pools`
 *                                           every pool of one token (the detail view)
 *
 * It works with a Demo key (api.coingecko.com) or a paid key (pro-api.coingecko.com). The key is only ever sent in
 * the request header.
 */
import type { AssetClass, Holders, Onchain, Quote, TopPool } from './assess';

/** CoinGecko categories read for each asset class. A coin in several takes every class it is listed under. */
export const CLASSES: Record<AssetClass, readonly string[]> = {
  stocks: [
    'tokenized-stock',
    'xstocks-ecosystem',
    'bstocks-ecosystem',
    'robinhood-chain-stocks-ecosystem',
    'tokenized-pre-ipo-stocks',
  ],
  etfs: ['tokenized-exchange-traded-funds-etfs'],
  commodities: ['tokenized-gold', 'tokenized-silver', 'tokenized-commodities'],
  treasuries: ['tokenized-treasuries'],
};
export const CATEGORIES = Object.values(CLASSES).flat();
export const classOf = (category: string): AssetClass =>
  (Object.keys(CLASSES) as AssetClass[]).find((c) => CLASSES[c].includes(category))!;

/**
 * The chains the monitor covers: CoinGecko asset platform id → its onchain (GeckoTerminal) network id. The chains
 * notes.markets runs on, the chains the large stock-token issuers use, and Arc and Stellar.
 */
export const PLATFORMS: Record<string, string> = {
  solana: 'solana',
  ethereum: 'eth',
  'binance-smart-chain': 'bsc',
  base: 'base',
  'arbitrum-one': 'arbitrum',
  robinhood: 'robinhood',
  ink: 'ink',
  mantle: 'mantle',
  'plume-network': 'plume-network',
  etherlink: 'etherlink',
  stellar: 'stellar',
  arc: 'arc',
};
/** The network every record from before other chains is on. */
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
    const res = await this.f(this.base + path, {
      headers: { [this.header]: this.o.apiKey, accept: 'application/json' },
    });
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

  /** Coin id → its addresses on the covered chains (onchain network id → address), for every coin CoinGecko lists. */
  async addresses(): Promise<Map<string, Record<string, string>>> {
    const rows = await this.get<{ id: string; platforms?: Record<string, string | null> }[]>(
      '/coins/list?include_platform=true',
    );
    const out = new Map<string, Record<string, string>>();
    for (const r of rows) {
      const on: Record<string, string> = {};
      for (const [platform, address] of Object.entries(r.platforms ?? {})) {
        const network = PLATFORMS[platform];
        if (network && address) on[network] = address;
      }
      if (Object.keys(on).length) out.set(r.id, on);
    }
    return out;
  }

  /** Pool figures for up to `MULTI` addresses on one network. One CoinGecko has no pools for is absent. */
  async pools(addresses: string[], at: number, network: string = NETWORK): Promise<Map<string, Onchain>> {
    if (addresses.length > MULTI) throw new Error(`at most ${MULTI} addresses a call`);
    const d = await this.get<RawMulti>(
      `/onchain/networks/${network}/tokens/multi/${addresses.join(',')}?include=top_pools`,
    );
    const poolsById = new Map((d.included ?? []).filter((x) => x.type === 'pool').map((p) => [p.id, p]));
    const out = new Map<string, Onchain>();
    for (const t of d.data ?? []) {
      const a = t.attributes;
      const first = t.relationships?.top_pools?.data?.[0]?.id;
      const p = first ? poolsById.get(first) : undefined;
      // EVM addresses come back lower-cased: key them as asked, whatever the case.
      const asked = addresses.find((x) => x.toLowerCase() === a.address.toLowerCase()) ?? a.address;
      out.set(asked, {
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

  /** Every pool CoinGecko tracks for one token, largest first. */
  async tokenPools(address: string, network: string = NETWORK): Promise<TopPool[]> {
    const d = await this.get<{ data?: RawPool[] }>(`/onchain/networks/${network}/tokens/${address}/pools`);
    return (d.data ?? []).map(pool).sort((a, b) => b.reserveUsd - a.reserveUsd);
  }

  /** The holder snapshot of one token. */
  async holders(address: string, at: number, network: string = NETWORK): Promise<Holders> {
    const d = await this.get<{ data?: { attributes?: RawInfo } }>(
      `/onchain/networks/${network}/tokens/${address}/info`,
    );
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
    attributes: {
      address: string;
      symbol?: string;
      price_usd?: string | null;
      total_reserve_in_usd?: string;
      volume_usd?: { h24?: string };
    };
    relationships?: { top_pools?: { data?: { id: string }[] } };
  }[];
  included?: RawPool[];
}
interface RawInfo {
  holders?: { count?: number; distribution_percentage?: Record<string, string>; last_updated?: string };
  mint_authority?: string;
  freeze_authority?: string;
}
