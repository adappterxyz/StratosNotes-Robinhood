import { describe, expect, it } from 'vitest';
import { DEFAULTS, type Token } from '../src/assess';
import { COVERED, usesOf } from '../src/covered';
import { listingAll } from '../src/http';
import { emptyState, SCHEDULE } from '../src/snapshot';

const token = (network: string, mint: string, symbol: string): Token => ({
  id: symbol.toLowerCase(),
  symbol,
  name: symbol,
  image: null,
  network,
  mint,
  classes: ['stocks'],
  quote: { price: 100, marketCap: null, volume24h: null, updatedAt: 0 },
  quoteAt: 0,
  onchain: null,
  holders: null,
});

describe('the tokens notes use', () => {
  it('comes from the product lists on each chain', () => {
    expect(COVERED.size).toBe(33 + 7 + 7 + 6 + 1);
    // Robinhood Chain NVDA, matched whatever the address case.
    expect(usesOf('robinhood', '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec')).toEqual(['underlying', 'collateral']);
    expect(usesOf('bsc', '0x7138B48DF7D98D7E3CC221BFE7192D0A178182D8')).toEqual(['underlying']); // SPYB
    expect(usesOf('solana', 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB')).toEqual(['collateral']); // TSLAx
    // The same address on another chain is another deployment, and not one notes use.
    expect(usesOf('eth', '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec')).toBeNull();
  });

  it('is all the listing shows with covered=1, counts included', () => {
    const s = emptyState();
    for (const t of [
      token('robinhood', '0xD0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC', 'NVDA'),
      token('solana', 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', 'TSLAx'),
      token('eth', '0x0000000000000000000000000000000000000001', 'OTHER'),
    ])
      s.tokens[`${t.network}:${t.mint}`] = t;
    const f = { networks: null, classes: null, market: false };
    expect(listingAll(s, 0, DEFAULTS, SCHEDULE, f).count).toBe(3);
    const only = listingAll(s, 0, DEFAULTS, SCHEDULE, { ...f, covered: true });
    expect(only.tokens.map((t) => [t.symbol, t.uses])).toEqual([
      ['NVDA', ['underlying', 'collateral']],
      ['TSLAx', ['collateral']],
    ]);
    expect(only.coverage.tokens).toBe(2);
    expect(Object.keys(only.coverage.byNetwork).sort()).toEqual(['robinhood', 'solana']);
  });
});
