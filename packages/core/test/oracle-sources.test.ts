import { describe, it, expect } from 'vitest';
import {
  COLLATERAL_SYMBOLS,
  FEED_CATALOGUE,
  oracleSourcesOfCollateral,
  oracleSourcesOfSymbol,
  oracleSourcesShort,
} from '../src';

describe('oracle sources', () => {
  it('names a source for every catalogue underlying', () => {
    for (const f of FEED_CATALOGUE) {
      const s = oracleSourcesOfSymbol(f.symbol);
      expect(s[0]?.role, f.symbol).toBe('price');
    }
  });

  it('a bStock: Atlas on BNB Chain, checked by CoinMarketCap', () => {
    const s = oracleSourcesOfSymbol('TSLAB');
    expect(s.map((x) => [x.role, x.provider])).toEqual([
      ['price', 'Atlas'],
      ['check', 'CoinMarketCap'],
    ]);
    expect(s[0].url).toBe('https://atlasoracle.io/feeds/933');
    expect(oracleSourcesShort(s)).toBe('Atlas · BNB Chain + CoinMarketCap check');
  });

  it('a stock and a crypto: Chainlink, on Robinhood Chain and Ethereum', () => {
    expect(oracleSourcesShort(oracleSourcesOfSymbol('TSLA'))).toBe('Chainlink · Robinhood Chain');
    const eth = oracleSourcesOfSymbol('ETH');
    expect(oracleSourcesShort(eth)).toBe('Chainlink · Ethereum');
    expect(eth[0].url).toMatch(/^https:\/\/etherscan\.io\/address\/0x/);
  });

  it('every collateral key but USD has a price source', () => {
    for (const c of COLLATERAL_SYMBOLS) expect(oracleSourcesOfCollateral(c).length > 0, c).toBe(c !== 'USD');
    expect(oracleSourcesShort(oracleSourcesOfCollateral('USD'))).toBe('face value (no oracle)');
  });

  it('a stock token on Solana: the share price from Chainlink, times the multiplier read from its mint', () => {
    const s = oracleSourcesOfCollateral('TSLAx');
    expect(s.map((x) => [x.role, x.provider, x.chain])).toEqual([
      ['price', 'Chainlink', 'Robinhood Chain'],
      ['multiplier', 'Solana', 'Solana devnet'],
    ]);
    expect(s[1].ref).toBe('4SvdB6QW7USiEsgwed8VKAxhJBarKk4SzQmnyUWkLR3V');
    expect(s[1].url).toBe(
      'https://explorer.solana.com/address/4SvdB6QW7USiEsgwed8VKAxhJBarKk4SzQmnyUWkLR3V?cluster=devnet',
    );
    expect(oracleSourcesShort(s)).toBe('Chainlink · Robinhood Chain + multiplier on Solana devnet');
  });
});
