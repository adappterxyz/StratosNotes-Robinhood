/**
 * Where an asset's price comes from, for people choosing it: the oracle that sets each fixing (or values the
 * collateral), the chain and contract it is read from, and any second source that must agree before a price is
 * written. Shown in the issue wizard next to every underlying and collateral asset.
 */
import { cmcIdOfFeed } from './atlas-feeds';
import { BASE_MAINNET_FEED_CHAIN } from './base-stocks';
import { BSC_MAINNET_FEED_CHAIN, isAtlasFeed, parseFeedRef } from '../feed-rpc';
import { SECOND_SOURCE_TOLERANCE_BPS, SECOND_SOURCE_TOLERANCE_CLOSED_BPS } from '../cmc';
import { RH_TOKEN_CHAIN } from './robinhood-tokens';
import { ASSET_CHAIN_LABELS, catalogueFeed, collateralFeed, FEED_CHAIN_LABELS, type CollateralSymbol } from './params';
import { isXStockSymbol, SOLANA_DEVNET, SOLANA_EXPLORER, XSTOCKS } from './solana-stocks';

export interface OracleSource {
  /** 'price': sets the value; 'check': must agree with it before it is used; 'multiplier': shares per token, which
   * the price is multiplied by (a stock token on Solana, read from the token itself). */
  role: 'price' | 'check' | 'multiplier';
  provider: 'Chainlink' | 'Atlas' | 'CoinMarketCap' | 'Solana';
  /** Chain the price is read on ("Ethereum", "BNB Chain"); empty for an off-chain source. */
  chain: string;
  /** Feed contract (or CoinMarketCap id), for display. */
  ref: string;
  /** A page where anyone can look the source up, when there is one. */
  url?: string;
  /** One line on what the price is of. */
  detail: string;
}

const EXPLORER_ADDRESS: Record<string, string> = {
  'ethereum-mainnet': 'https://etherscan.io/address/',
  'ethereum-mainnet-arbitrum-1': 'https://arbiscan.io/address/',
  [BASE_MAINNET_FEED_CHAIN]: 'https://basescan.org/address/',
  [BSC_MAINNET_FEED_CHAIN]: 'https://bscscan.com/address/',
};

/** The oracle sources of a feed reference ({ feed, feedChain }), primary first. */
export function oracleSourcesOfFeed(f: { feed: string; feedChain: string; assetClass?: string }): OracleSource[] {
  const chain = FEED_CHAIN_LABELS[f.feedChain] ?? f.feedChain;
  const { address, atlasId } = parseFeedRef(f.feed);
  if (isAtlasFeed(f.feed)) {
    const out: OracleSource[] = [
      {
        role: 'price',
        provider: 'Atlas',
        chain,
        ref: `Multi-Feed ${address} #${atlasId}`,
        url: `https://atlasoracle.io/feeds/${atlasId}`,
        detail: "the token's own price, published around the clock",
      },
    ];
    const cmc = cmcIdOfFeed(f);
    if (cmc !== undefined)
      out.push({
        role: 'check',
        provider: 'CoinMarketCap',
        chain: '',
        ref: `id ${cmc}`,
        detail: `must agree within ${SECOND_SOURCE_TOLERANCE_BPS / 100}% (${SECOND_SOURCE_TOLERANCE_CLOSED_BPS / 100}% while the US market is closed), or the check waits`,
      });
    return out;
  }
  const base = EXPLORER_ADDRESS[f.feedChain];
  return [
    {
      role: 'price',
      provider: 'Chainlink',
      chain,
      ref: address,
      url: base ? base + address : undefined,
      detail:
        f.feedChain === RH_TOKEN_CHAIN && (f.assetClass ?? 'Stocks') === 'Stocks'
          ? "Robinhood's stock token (share price × the token's multiplier)"
          : f.feedChain === BASE_MAINNET_FEED_CHAIN
            ? "Coinbase's stock token (share price × the token's multiplier)"
            : 'data feed (AggregatorV3)',
    },
  ];
}

/** The sources of an underlying, by its symbol; empty if it has no feed in the catalogue. */
export const oracleSourcesOfSymbol = (symbol: string): OracleSource[] => {
  const f = catalogueFeed(symbol);
  return f ? oracleSourcesOfFeed(f) : [];
};

/** The sources a collateral key is valued with; empty for USD (cash, taken at face value). */
export const oracleSourcesOfCollateral = (c: CollateralSymbol): OracleSource[] => {
  const f = collateralFeed(c);
  if (!f) return [];
  if (!isXStockSymbol(c)) return oracleSourcesOfFeed(f);
  // A stock token on Solana: the share's price from Chainlink (Robinhood's token over its own multiplier), times the
  // Solana token's multiplier, read from its mint.
  const x = XSTOCKS[c];
  return [
    ...oracleSourcesOfFeed(f).map((s) => ({
      ...s,
      detail: `the ${x.ticker} share price: Robinhood's stock token ÷ its multiplier`,
    })),
    {
      role: 'multiplier',
      provider: 'Solana',
      chain: ASSET_CHAIN_LABELS[SOLANA_DEVNET],
      ref: x.mint,
      url: SOLANA_EXPLORER('address', x.mint),
      detail: `shares per ${c}, read from the token itself; a change the issuer announces pauses pricing until it takes effect`,
    },
  ];
};

/** Short form for chips and tooltips: "Chainlink · Ethereum", "Atlas · BNB Chain + CoinMarketCap check". */
export const oracleSourcesShort = (s: OracleSource[]): string =>
  s.length
    ? s
        .map((x) =>
          x.role === 'check'
            ? `${x.provider} check`
            : x.role === 'multiplier'
              ? `multiplier on ${x.chain}`
              : x.chain
                ? `${x.provider} · ${x.chain}`
                : x.provider,
        )
        .join(' + ')
    : 'face value (no oracle)';
