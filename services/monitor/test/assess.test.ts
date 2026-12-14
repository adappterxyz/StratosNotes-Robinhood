import { describe, expect, it } from 'vitest';
import { assess, DEFAULTS, impactPct, maxSaleUsd, type Token } from '../src/assess';

const NOW = 1_800_000_000;
const token = (over: Partial<Token> = {}): Token => ({
  id: 'x',
  symbol: 'Xx',
  name: 'X',
  image: null,
  mint: 'Mint1111111111111111111111111111111111111111',
  quote: { price: 100, volume24h: 1e6, marketCap: 1e8, updatedAt: NOW - 60 },
  quoteAt: NOW,
  onchain: {
    price: 100.5,
    reserveUsd: 2_000_000,
    volume24h: 300_000,
    topPool: { address: 'P', name: 'Xx / USDC', dex: 'raydium-clmm', reserveUsd: 1_500_000, volume24h: 250_000, trades24h: 400, traders24h: 90, createdAt: null },
    at: NOW - 600,
  },
  holders: { count: 5000, top10: 60, next10: 10, next20: 8, rest: 22, mintAuthority: 'yes', freezeAuthority: 'yes', updatedAt: NOW - 3600, at: NOW - 3600 },
  ...over,
});
const ids = (t: Token, th = DEFAULTS) => assess(t, NOW, th).flags.map((f) => f.id);

describe('impact estimate', () => {
  it('is the constant-product loss against half the reserve', () => {
    expect(impactPct(10_000, 2_000_000)).toBeCloseTo((10_000 / 1_010_000) * 100, 10);
    expect(impactPct(0, 1000)).toBe(0);
    expect(impactPct(10_000, 0)).toBe(100);
  });
  it('maxSaleUsd is its inverse', () => {
    const max = maxSaleUsd(2_000_000, 2);
    expect(impactPct(max, 2_000_000)).toBeCloseTo(2, 10);
    expect(maxSaleUsd(0, 2)).toBe(0);
  });
});

describe('assess', () => {
  it('raises nothing for a deep, traded, spread-out token with fresh data', () => {
    const a = assess(token(), NOW);
    expect(a.status).toBe('none');
    expect(a.flags).toEqual([]);
    expect(a.gaps).toEqual([]);
    expect(a.gapPct).toBeCloseTo(0.5, 6);
  });
  it('flags thin liquidity by the size of the sale', () => {
    const t = token({ onchain: { ...token().onchain!, reserveUsd: 100_000 } });
    expect(ids(t)).toContain('thin');
    expect(ids(t, { ...DEFAULTS, positionUsd: 500 })).not.toContain('thin');
  });
  it('flags a token with next to nothing in pools as having no usable pool, and nothing else about its pools', () => {
    const t = token({ onchain: { price: 80, reserveUsd: 0.25, volume24h: 0, topPool: null, at: NOW } });
    expect(ids(t)).toEqual(['no-market']);
  });
  it('flags sparse trading on few swaps or little volume', () => {
    const o = token().onchain!;
    expect(ids(token({ onchain: { ...o, topPool: { ...o.topPool!, trades24h: 3 } } }))).toContain('sparse');
    expect(ids(token({ onchain: { ...o, volume24h: 1200 } }))).toContain('sparse');
  });
  it('flags a pool price away from the quote', () => {
    const t = token({ onchain: { ...token().onchain!, price: 95 } });
    expect(ids(t)).toContain('gap');
    expect(assess(t, NOW).gapPct).toBeCloseTo(-5, 6);
  });
  it('flags concentrated ownership at the threshold', () => {
    expect(ids(token({ holders: { ...token().holders!, top10: 80 } }))).toContain('concentrated');
    expect(ids(token({ holders: { ...token().holders!, top10: 79.9 } }))).not.toContain('concentrated');
  });
  it('flags a quote CoinGecko had not updated for over an hour when it was read', () => {
    expect(ids(token({ quote: { ...token().quote, updatedAt: NOW - 2 * 3600 } }))).toContain('stale-quote');
  });
  it('never reports missing data as clear', () => {
    const a = assess(token({ onchain: null, holders: null }), NOW);
    expect(a.status).toBe('unknown');
    expect(a.gaps.map((g) => g.id)).toEqual(['no-pool-data', 'no-holder-data']);
    expect(a.impactPct).toBeNull();
    const b = assess(token({ holders: { ...token().holders!, top10: null } }), NOW);
    expect(b.status).toBe('unknown');
  });
  it('reports data the monitor read long ago as out of date', () => {
    const a = assess(token({ onchain: { ...token().onchain!, at: NOW - 13 * 3600 }, quoteAt: NOW - 13 * 3600, quote: { ...token().quote, updatedAt: NOW - 13 * 3600 - 60 } }), NOW);
    expect(a.gaps.map((g) => g.id)).toEqual(['stale-quote-data', 'stale-pool-data']);
    expect(a.status).toBe('unknown');
  });
  it('a flag outranks a gap', () => {
    expect(assess(token({ holders: null, onchain: { ...token().onchain!, reserveUsd: 5000 } }), NOW).status).toBe('flagged');
  });
});
