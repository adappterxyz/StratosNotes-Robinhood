/**
 * The tokens notes.markets notes actually use, per chain: the Assets tab (GET /api/monitor?covered=1) shows these
 * and nothing else. Taken from the product's own lists in packages/core, so a token added there shows up here:
 *  - Robinhood Chain: Robinhood's stock tokens, the price of every stock underlying, and what a note on Robinhood
 *    Chain pledges or delivers (robinhood-tokens.ts);
 *  - BNB Chain: Binance's bStocks, underlyings priced by Atlas and collateral (bnb-stocks.ts, atlas-feeds.ts), and
 *    seven more bStocks Atlas prices that notes take as underlyings only (ATLAS_ONLY: their addresses are below);
 *  - Base: Coinbase's B20 stocks, collateral valued by Chainlink's per-token feeds (base-stocks.ts);
 *  - Solana: the xStocks locked as collateral for a note on another chain (solana-stocks.ts).
 */
import { ATLAS_ONLY, type AtlasOnlySymbol } from '../../../packages/core/src/products/atlas-feeds';
import { B20_STOCKS } from '../../../packages/core/src/products/base-stocks';
import { BSTOCKS } from '../../../packages/core/src/products/bnb-stocks';
import { RH_STOCK_TOKENS } from '../../../packages/core/src/products/robinhood-tokens';
import { XSTOCKS } from '../../../packages/core/src/products/solana-stocks';

/** What a note does with the token. */
export type Use = 'underlying' | 'collateral';

/**
 * The ATLAS_ONLY bStocks on BNB Chain mainnet: CoinGecko's addresses, each checked with `symbol()` on
 * bsc-dataseed.bnbchain.org on 2026-12-15.
 */
const ATLAS_ONLY_TOKENS: Record<AtlasOnlySymbol, string> = {
  SPYB: '0x7138b48df7d98d7e3cc221bfe7192d0a178182d8',
  QQQB: '0x205812cdbed920aff76c6580abd681a46d11efc7',
  COINB: '0x585bde7c54abb5ccd7791f923d6c2187635f3952',
  MSTRB: '0xe87afb3076aeb0f9b14e368de8145ae6a2826a14',
  AMDB: '0x75fd4cf6f8392e41e70391d60c90c0d5211603a1',
  PLTRB: '0x0ca5d51d0277bd006fd9607d3e560785ebad8222',
  NFLXB: '0xd6829ea836b6fa224d099d40e54b31262f874631',
};

/** EVM addresses are compared in lower case; Solana mints as they are. */
const norm = (network: string, address: string) => (network === 'solana' ? address : address.toLowerCase());
const keyOf = (network: string, address: string) => `${network}:${norm(network, address)}`;

/** `${network}:${address}` -> what notes use the token for. */
export const COVERED: ReadonlyMap<string, Use[]> = new Map<string, Use[]>([
  ...Object.values(RH_STOCK_TOKENS).map(
    (a) => [keyOf('robinhood', a), ['underlying', 'collateral']] as [string, Use[]],
  ),
  ...Object.values(BSTOCKS).map((b) => [keyOf('bsc', b.mainnetToken), ['underlying', 'collateral']] as [string, Use[]]),
  ...(Object.keys(ATLAS_ONLY) as AtlasOnlySymbol[]).map(
    (s) => [keyOf('bsc', ATLAS_ONLY_TOKENS[s]), ['underlying']] as [string, Use[]],
  ),
  ...Object.values(B20_STOCKS).map((b) => [keyOf('base', b.mainnetToken), ['collateral']] as [string, Use[]]),
  ...Object.values(XSTOCKS).map((x) => [keyOf('solana', x.mainnetMint), ['collateral']] as [string, Use[]]),
]);

/** What notes use this deployment for, or null when no note uses it. */
export const usesOf = (network: string, address: string): Use[] | null => COVERED.get(keyOf(network, address)) ?? null;
