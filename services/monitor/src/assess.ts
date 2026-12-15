/**
 * The collateral monitor's rules: what makes a tokenized asset (a stock, an ETF, gold, a treasury fund) hard to unwind
 * on the chain it is pledged on.
 *
 * Pure functions over the figures the monitor has stored (CoinGecko's quoted market, its onchain pool data and its
 * holder snapshot). A flag says "review this before pledging it"; no flag is not an approval. Whatever is missing or
 * out of date is reported as unknown, never as clear.
 */

export interface Quote {
  /** CoinGecko's quoted price in USD (the aggregate across the venues it tracks). */
  price: number | null;
  /** 24-hour volume in USD across all tracked venues. */
  volume24h: number | null;
  marketCap: number | null;
  /** When CoinGecko last updated the quote, unix seconds. */
  updatedAt: number | null;
}

export interface TopPool {
  address: string;
  name: string;
  dex: string;
  /** Both sides of the pool, in USD. */
  reserveUsd: number;
  volume24h: number;
  /** Swaps in the last 24 hours. */
  trades24h: number;
  traders24h: number;
  createdAt: number | null;
}

export interface Onchain {
  /** The token's symbol as its onchain metadata spells it. */
  symbol?: string;
  /** Price in the token's pools on its chain, USD. */
  price: number | null;
  /** Liquidity in all of the token's pools on its chain, both sides, USD. */
  reserveUsd: number;
  /** 24-hour volume in its pools on its chain, USD. */
  volume24h: number;
  topPool: TopPool | null;
  /** When the monitor read this, unix seconds. */
  at: number;
}

export interface Holders {
  count: number | null;
  /** Share of supply held by the ten largest token accounts, percent. */
  top10: number | null;
  next10: number | null;
  next20: number | null;
  rest: number | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** When CoinGecko took the snapshot, unix seconds. */
  updatedAt: number | null;
  /** When the monitor read this, unix seconds. */
  at: number;
}

/** The kinds of asset the monitor follows, by CoinGecko category (coingecko.ts CLASSES). */
export type AssetClass = 'stocks' | 'etfs' | 'commodities' | 'treasuries';

/**
 * One deployment of an asset: a coin on one chain. The same coin on two chains is two tokens, because collateral is
 * pledged and sold on one chain, and its market there is what matters.
 */
export interface Token {
  /** CoinGecko coin id. */
  id: string;
  symbol: string;
  name: string;
  image: string | null;
  /** CoinGecko's onchain network id (`solana`, `eth`, `bsc`, `base`, `robinhood`, …). Absent on records from before
   * the monitor covered other chains: those are Solana. */
  network?: string;
  /** The token's address on its network (on Solana, its mint). */
  mint: string;
  /** The asset classes of the coin; absent on records from before classes: those are stocks. */
  classes?: AssetClass[];
  quote: Quote;
  /** When the monitor read the quote, unix seconds. */
  quoteAt: number;
  onchain: Onchain | null;
  holders: Holders | null;
}

export interface Thresholds {
  /** The position an issuer would have to sell, USD. */
  positionUsd: number;
  /** Estimated loss on selling it, percent, above which liquidity is thin. */
  maxImpactPct: number;
  /** Pools below this, USD, are treated as no market at all. */
  minReserveUsd: number;
  /** Fewer swaps than this in 24 hours in the main pool is sparse trading. */
  minTrades24h: number;
  /** Less volume than this in 24 hours in the token's pools on its chain, USD, is sparse trading. */
  minVolume24h: number;
  /** A top-ten share at or above this, percent, is concentrated. */
  maxTop10Pct: number;
  /** A gap between the quoted price and the pool price above this, percent, is flagged. */
  maxGapPct: number;
  /** A quote older than this, seconds, is stale. */
  maxQuoteAgeSec: number;
  /** Pool data older than this, seconds, is stale. */
  maxOnchainAgeSec: number;
  /** A holder snapshot older than this, seconds, is stale. */
  maxHoldersAgeSec: number;
}

export const DEFAULTS: Thresholds = {
  positionUsd: 10_000,
  maxImpactPct: 2,
  minReserveUsd: 1_000,
  minTrades24h: 10,
  minVolume24h: 5_000,
  maxTop10Pct: 80,
  maxGapPct: 2,
  maxQuoteAgeSec: 3_600,
  maxOnchainAgeSec: 12 * 3_600,
  maxHoldersAgeSec: 10 * 86_400,
};

export type FlagId = 'no-market' | 'thin' | 'sparse' | 'concentrated' | 'gap' | 'stale-quote';
export type GapId =
  'stale-quote-data' | 'no-pool-data' | 'stale-pool-data' | 'no-holder-data' | 'stale-holder-data' | 'no-quote';

export interface Flag {
  id: FlagId;
  label: string;
  why: string;
}
export interface Gap {
  id: GapId;
  label: string;
  why: string;
}

export interface Assessment {
  /** `flagged`: at least one rule tripped. `unknown`: none tripped but something could not be checked. `none`: every check ran and none tripped. */
  status: 'flagged' | 'unknown' | 'none';
  flags: Flag[];
  /** Checks that could not be made. */
  gaps: Gap[];
  /** Estimated loss on selling `positionUsd` into the token's pools, percent; null when there is no pool data. */
  impactPct: number | null;
  /** The largest sale, USD, estimated to lose no more than `maxImpactPct`; null when there is no pool data. */
  maxSaleUsd: number | null;
  /** Pool price against the quoted price, percent (positive: the pools are dearer); null when either is missing. */
  gapPct: number | null;
}

/**
 * Estimated loss, percent, on selling `sizeUsd` of a token into pools that hold `reserveUsd` in all.
 *
 * It treats the pools as one constant-product pool with half the reserve on each side: selling V into a side worth
 * X returns V·X/(X+V), a loss of V/(X+V). Real pools differ: concentrated-liquidity pools lose less while the price
 * stays inside the funded range and more beyond it, and a pool rarely holds exactly half on each side. It is a
 * screen for "can this be sold at all", not a quote.
 */
export function impactPct(sizeUsd: number, reserveUsd: number): number {
  if (!(sizeUsd > 0)) return 0;
  const side = reserveUsd / 2;
  if (!(side > 0)) return 100;
  return (sizeUsd / (side + sizeUsd)) * 100;
}

/** The largest sale, USD, whose estimated loss stays at or under `maxPct` (the inverse of `impactPct`). */
export function maxSaleUsd(reserveUsd: number, maxPct: number): number {
  const side = reserveUsd / 2;
  if (!(side > 0) || !(maxPct > 0)) return 0;
  if (maxPct >= 100) return Infinity;
  return (side * maxPct) / (100 - maxPct);
}

const usd = (n: number) =>
  n >= 1e6
    ? `$${(n / 1e6).toFixed(2)}M`
    : n >= 1e3
      ? `$${(n / 1e3).toFixed(1).replace('.0', '')}k`
      : `$${n.toFixed(n < 10 ? 2 : 0)}`;
const pct = (n: number) => `${n.toFixed(n < 10 ? 1 : 0)}%`;
const ago = (sec: number) =>
  sec < 3_600
    ? `${Math.round(sec / 60)} min`
    : sec < 2 * 86_400
      ? `${Math.round(sec / 3_600)} h`
      : `${Math.round(sec / 86_400)} days`;

/** Display names of the networks the monitor covers (CoinGecko onchain network ids). */
export const NETWORK_NAMES: Record<string, string> = {
  solana: 'Solana',
  eth: 'Ethereum',
  bsc: 'BNB Chain',
  base: 'Base',
  arbitrum: 'Arbitrum',
  robinhood: 'Robinhood Chain',
  ink: 'Ink',
  mantle: 'Mantle',
  'plume-network': 'Plume',
  etherlink: 'Etherlink',
  stellar: 'Stellar',
  arc: 'Arc',
};
export const networkOf = (t: Pick<Token, 'network'>) => t.network ?? 'solana';
export const networkName = (n: string) => NETWORK_NAMES[n] ?? n;
export const classesOf = (t: Pick<Token, 'classes'>): AssetClass[] => t.classes ?? ['stocks'];
/** The key a token is stored and addressed by: `<network>:<address>`. */
export const keyOf = (t: Pick<Token, 'network' | 'mint'>) => `${networkOf(t)}:${t.mint}`;

/** Apply the rules to one token as of `now` (unix seconds). */
export function assess(t: Token, now: number, th: Thresholds = DEFAULTS): Assessment {
  const chain = networkName(networkOf(t));
  const flags: Flag[] = [];
  const gaps: Gap[] = [];
  let impact: number | null = null;
  let maxSale: number | null = null;
  let gap: number | null = null;

  const q = t.quote;
  if (q.price == null || q.updatedAt == null) {
    gaps.push({ id: 'no-quote', label: 'No quoted price', why: 'CoinGecko returned no price for this token.' });
  } else {
    // Stale means CoinGecko's own quote was old when the monitor read it, not that the monitor read it a while ago.
    if (t.quoteAt - q.updatedAt > th.maxQuoteAgeSec)
      flags.push({
        id: 'stale-quote',
        label: 'Stale price',
        why: `When read, the quoted price had not been updated for ${ago(t.quoteAt - q.updatedAt)}.`,
      });
    if (now - t.quoteAt > th.maxOnchainAgeSec)
      gaps.push({
        id: 'stale-quote-data',
        label: 'Quote out of date',
        why: `The monitor last read the quote ${ago(now - t.quoteAt)} ago.`,
      });
  }

  const o = t.onchain;
  if (!o) {
    gaps.push({
      id: 'no-pool-data',
      label: 'Pools not read yet',
      why: `The monitor has not read this token’s pools on ${chain}.`,
    });
  } else {
    if (now - o.at > th.maxOnchainAgeSec)
      gaps.push({
        id: 'stale-pool-data',
        label: 'Pool data out of date',
        why: `The pool figures were read ${ago(now - o.at)} ago.`,
      });
    impact = impactPct(th.positionUsd, o.reserveUsd);
    maxSale = maxSaleUsd(o.reserveUsd, th.maxImpactPct);
    if (o.reserveUsd < th.minReserveUsd) {
      flags.push({
        id: 'no-market',
        label: 'No usable pool',
        why:
          o.reserveUsd > 0
            ? `Its pools on ${chain} hold ${usd(o.reserveUsd)} in all.`
            : `CoinGecko tracks no pool with liquidity for it on ${chain}.`,
      });
    } else {
      if (impact > th.maxImpactPct)
        flags.push({
          id: 'thin',
          label: 'Thin liquidity',
          why: `Selling ${usd(th.positionUsd)} into pools holding ${usd(o.reserveUsd)} would lose about ${pct(impact)}.`,
        });
      const trades = o.topPool?.trades24h ?? 0;
      if (trades < th.minTrades24h || o.volume24h < th.minVolume24h)
        flags.push({
          id: 'sparse',
          label: 'Sparse trading',
          why: `${trades} swap${trades === 1 ? '' : 's'} in its main pool and ${usd(o.volume24h)} traded on ${chain} in 24 hours.`,
        });
      if (q.price != null && q.price > 0 && o.price != null) {
        gap = (o.price / q.price - 1) * 100;
        if (Math.abs(gap) > th.maxGapPct)
          flags.push({
            id: 'gap',
            label: 'Price gap',
            why: `The pool price on ${chain} is ${pct(Math.abs(gap))} ${gap > 0 ? 'above' : 'below'} the quoted price.`,
          });
      }
    }
  }

  const h = t.holders;
  if (!h || h.top10 == null) {
    gaps.push({
      id: 'no-holder-data',
      label: 'Holders not checked',
      why: h
        ? 'CoinGecko has no holder snapshot for this token.'
        : 'The monitor has not read this token’s holder snapshot yet.',
    });
  } else {
    if (h.updatedAt != null && now - h.updatedAt > th.maxHoldersAgeSec)
      gaps.push({
        id: 'stale-holder-data',
        label: 'Holder data out of date',
        why: `The holder snapshot is ${ago(now - h.updatedAt)} old.`,
      });
    if (h.top10 >= th.maxTop10Pct)
      flags.push({
        id: 'concentrated',
        label: 'Concentrated',
        why: `The ten largest accounts hold ${pct(h.top10)} of the supply${h.count != null ? `, out of ${h.count.toLocaleString('en-US')} holders` : ''}.`,
      });
  }

  return {
    status: flags.length ? 'flagged' : gaps.length ? 'unknown' : 'none',
    flags,
    gaps,
    impactPct: impact,
    maxSaleUsd: maxSale,
    gapPct: gap,
  };
}
