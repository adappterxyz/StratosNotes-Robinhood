import { describe, expect, it } from 'vitest';
import { CATEGORIES, CoinGecko } from '../src/coingecko';
import { DISCOVERY_CALLS, emptyState, load, save, SCHEDULE, tick, type Storage } from '../src/snapshot';
import { handle } from '../src/http';

const NOW = 1_800_000_000;
const mintOf = (i: number) => `Mint${String(i).padStart(4, '0')}${'1'.repeat(36)}`;
/** A checksummed-looking EVM address for coin i (CoinGecko lists them mixed-case, its onchain API lower-case). */
const evmOf = (i: number) => `0xAbC${String(i).padStart(4, '0')}${'d'.repeat(33)}`;
const memory = (init: Record<string, string> = {}) => {
  const mem = new Map(Object.entries(init));
  const store: Storage = { get: async (k) => mem.get(k) ?? null, put: async (k, v) => void mem.set(k, v) };
  return { mem, store };
};

interface Fake {
  /** Stock tokens on Solana. */
  n: number;
  /** The first `withPools` of them have pools. */
  withPools: number;
  /** Of those coins, the first `onBsc` are also on BNB Chain (no pools there). */
  onBsc?: number;
  /** A gold token on Ethereum, with pools. */
  gold?: boolean;
}

function fake({ n, withPools, onBsc = 0, gold = false }: Fake) {
  const calls: string[] = [];
  const quote = (id: string, symbol: string, name: string) => ({
    id,
    symbol,
    name,
    image: null,
    current_price: 100,
    total_volume: 1000,
    market_cap: 1e6,
    last_updated: new Date((NOW - 30) * 1000).toISOString(),
  });
  const pooled = (a: string) => (a.startsWith('Mint') ? Number(a.slice(4, 8)) < withPools : a === '0xgold');
  const f = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v3', '');
    calls.push(path + (url.search ? `?${url.searchParams.get('category') ?? ''}` : ''));
    const body = (() => {
      if (path === '/coins/markets') {
        if (url.searchParams.get('page') !== '1') return [];
        const cat = url.searchParams.get('category');
        if (cat === 'tokenized-stock')
          return Array.from({ length: n }, (_, i) => quote(`coin-${i}`, `s${i}x`, `Stock ${i}`));
        if (cat === 'xstocks-ecosystem') return n ? [quote('coin-0', 's0x', 'Stock 0')] : [];
        if (cat === 'tokenized-gold' && gold) return [quote('gold', 'xau', 'Gold')];
        return [];
      }
      if (path === '/coins/list')
        return [
          ...Array.from({ length: n }, (_, i) => ({
            id: `coin-${i}`,
            platforms: {
              solana: mintOf(i),
              ...(i < onBsc ? { 'binance-smart-chain': evmOf(i) } : {}),
              'some-chain': '0x9',
            },
          })),
          { id: 'gold', platforms: { ethereum: '0xgold' } },
          { id: 'other', platforms: { ethereum: '0x1' } },
        ];
      if (path.includes('/tokens/multi/')) {
        const asked = path.split('/tokens/multi/')[1]!.split(',');
        const have = asked.filter(pooled);
        return {
          data: have.map((m) => ({
            attributes: {
              address: m.toLowerCase() === m ? m : m,
              price_usd: '101',
              total_reserve_in_usd: '500000',
              volume_usd: { h24: '90000' },
            },
            relationships: { top_pools: { data: [{ id: `p_${m}` }] } },
          })),
          included: have.map((m) => ({
            id: `p_${m}`,
            type: 'pool',
            attributes: {
              address: `P${m}`,
              name: 'S / USDC',
              reserve_in_usd: '400000',
              volume_usd: { h24: '80000' },
              transactions: { h24: { buys: 40, sells: 60, unique_traders: 30 } },
            },
            relationships: { dex: { data: { id: 'raydium-clmm' } } },
          })),
        };
      }
      if (path.endsWith('/info'))
        return {
          data: {
            attributes: {
              holders: {
                count: 1234,
                distribution_percentage: { top_10: '91.5', '11_20': '3', '21_40': '2', rest: '3.5' },
                last_updated: new Date((NOW - 100) * 1000).toISOString(),
              },
              mint_authority: 'yes',
              freeze_authority: 'yes',
            },
          },
        };
      if (path.endsWith('/pools')) return { data: [] };
      return { error: 'unexpected' };
    })();
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { calls, cg: new CoinGecko({ apiKey: 'test', fetch: f }) };
}

describe('tick', () => {
  it('discovers, reads pools in batches of 30, then holders for tokens with pools, within the call limit', async () => {
    const { calls, cg } = fake({ n: 70, withPools: 40 });
    const s = emptyState();
    const r = await tick(s, cg, NOW, 30);
    expect(Object.keys(s.tokens)).toHaveLength(70);
    // a list page per category + the address list + 3 pool batches + holder snapshots up to 30
    const lists = CATEGORIES.length;
    expect(r.calls).toBe(30);
    expect(calls).toHaveLength(30);
    expect(s.calls).toBe(30);
    const all = Object.values(s.tokens);
    expect(all.every((t) => t.onchain)).toBe(true);
    expect(all.filter((t) => t.onchain!.reserveUsd > 0)).toHaveLength(40);
    expect(all.filter((t) => t.holders)).toHaveLength(30 - lists - 1 - 3);
    expect(all.filter((t) => t.holders).every((t) => t.onchain!.reserveUsd > 0)).toBe(true);
    expect(r.touched).toEqual(['solana']);

    const r2 = await tick(s, cg, NOW + 60, 30);
    expect(r2.calls).toBe(40 - (30 - lists - 4)); // the rest of the 40 tokens with pools
    expect((await tick(s, cg, NOW + 120, 30)).calls).toBe(0);
  });

  it('keeps one token per coin and chain, with its classes, and reads each chain’s pools apart', async () => {
    const { calls, cg } = fake({ n: 3, withPools: 3, onBsc: 2, gold: true });
    const s = emptyState();
    await tick(s, cg, NOW, 30);
    expect(Object.keys(s.tokens).sort()).toEqual(
      [
        `bsc:${evmOf(0)}`,
        `bsc:${evmOf(1)}`,
        'eth:0xgold',
        `solana:${mintOf(0)}`,
        `solana:${mintOf(1)}`,
        `solana:${mintOf(2)}`,
      ].sort(),
    );
    expect(s.tokens['eth:0xgold']!.classes).toEqual(['commodities']);
    expect(s.tokens[`solana:${mintOf(0)}`]!.classes).toEqual(['stocks']);
    const multi = calls.filter((c) => c.includes('/tokens/multi/'));
    expect(multi.map((c) => c.split('/')[3]).sort()).toEqual(['bsc', 'eth', 'solana']);
    // A BNB Chain address matched whatever its case; it has no pools there, so it has no market.
    expect(s.tokens[`bsc:${evmOf(0)}`]!.onchain!.reserveUsd).toBe(0);
    expect(s.tokens['eth:0xgold']!.onchain!.reserveUsd).toBe(500_000);
  });

  it('re-reads a token with no market less often than one with a market', async () => {
    const { cg } = fake({ n: 2, withPools: 1 });
    const s = emptyState();
    await tick(s, cg, NOW, 30);
    const later = NOW + SCHEDULE.poolsEverySec + 1;
    await tick(s, cg, later, 30);
    expect(s.tokens[`solana:${mintOf(0)}`]!.onchain!.at).toBe(later);
    expect(s.tokens[`solana:${mintOf(1)}`]!.onchain!.at).toBe(NOW);
    const idle = NOW + SCHEDULE.idlePoolsEverySec + 1;
    await tick(s, cg, idle, 30);
    expect(s.tokens[`solana:${mintOf(1)}`]!.onchain!.at).toBe(idle);
  });

  it('stops at the day’s budget and starts again the next day', async () => {
    const { cg } = fake({ n: 70, withPools: 40 });
    const s = emptyState();
    const sched = { ...SCHEDULE, dailyCalls: DISCOVERY_CALLS + 2 };
    const r = await tick(s, cg, NOW, 30, sched);
    expect(r.calls).toBe(DISCOVERY_CALLS + 2);
    expect((await tick(s, cg, NOW + 60, 30, sched)).calls).toBe(0);
    expect((await tick(s, cg, NOW + 86_400, 30, sched)).calls).toBeGreaterThan(0);
  });

  it('does not start discovery it cannot finish', async () => {
    const { cg } = fake({ n: 5, withPools: 5 });
    const s = emptyState();
    expect((await tick(s, cg, NOW, DISCOVERY_CALLS - 1)).calls).toBe(0);
    expect(s.discoveredAt).toBe(0);
  });
});

describe('storage', () => {
  it('stores each network apart, the images once, and reads it all back', async () => {
    const { cg } = fake({ n: 3, withPools: 3, onBsc: 2, gold: true });
    const s = emptyState();
    await tick(s, cg, NOW, 30);
    const { mem, store } = memory();
    await save(store, s);
    expect([...mem.keys()].sort()).toEqual(['mon:meta', 'mon:net:bsc', 'mon:net:eth', 'mon:net:solana']);
    expect(mem.get('mon:net:solana')).not.toContain('"image"');
    const back = await load(store);
    expect(back.tokens).toEqual(s.tokens);
    expect(back.calls).toBe(s.calls);

    // Only the networks named are rewritten.
    s.tokens['eth:0xgold']!.symbol = 'XAUt';
    mem.set('mon:net:solana', 'untouched');
    await save(store, s, ['eth']);
    expect(mem.get('mon:net:solana')).toBe('untouched');
    expect(mem.get('mon:net:eth')).toContain('XAUt');
  });

  it('carries over the Solana-only record, keeping what it read, and discovers again', async () => {
    const { cg } = fake({ n: 3, withPools: 3 });
    const old = emptyState();
    await tick(old, cg, NOW, 30);
    // The old record: tokens by mint, no network, no classes.
    const legacy = {
      ...old,
      tokens: Object.fromEntries(
        Object.values(old.tokens).map((t) => {
          const { network: _n, classes: _c, ...rest } = t;
          return [t.mint, rest];
        }),
      ),
    };
    const { store } = memory({ state: JSON.stringify(legacy) });
    const s = await load(store);
    expect(Object.keys(s.tokens)).toEqual(Object.keys(old.tokens));
    expect(s.tokens[`solana:${mintOf(0)}`]!.onchain).toEqual(old.tokens[`solana:${mintOf(0)}`]!.onchain);
    expect(s.discoveredAt).toBe(0);
    expect(s.addresses).toEqual({});
  });
});

describe('GET /api/monitor', () => {
  const setUp = async (f: Fake) => {
    const { cg } = fake(f);
    const s = emptyState();
    await tick(s, cg, NOW, 30);
    await tick(s, cg, NOW + 60, 30);
    const { store } = memory();
    await save(store, s);
    return { cg, store, deps: { store, cg, solanaRpc: 'http://rpc.invalid', now: () => NOW + 120 } };
  };

  it('answers as before for Solana stock tokens, with flags and what has not been checked', async () => {
    const { store, cg, deps } = await setUp({ n: 35, withPools: 2, onBsc: 3, gold: true });
    const res = await handle(new Request('http://x/api/monitor?position=50000'), deps);
    const body = (await res!.json()) as any;
    expect(body.coverage).toMatchObject({ tokens: 35, poolsRead: 35, holdersRead: 2, flagged: 35 });
    expect(body.thresholds.positionUsd).toBe(50_000);
    expect(body.tokens.every((t: any) => t.network === 'solana')).toBe(true);
    const first = body.tokens[0];
    expect(first.assessment.flags.map((f: any) => f.id)).toEqual(['thin', 'concentrated']);
    const none = body.tokens.find((t: any) => t.onchain.reserveUsd === 0);
    expect(none.assessment.flags.map((f: any) => f.id)).toEqual(['no-market']);
    expect(none.assessment.flags[0].why).toContain('on Solana');
    expect(await handle(new Request('http://x/api/notes'), { store, cg, solanaRpc: 'http://rpc.invalid' })).toBeNull();
    expect((await handle(new Request('http://x/api/monitor/token/' + mintOf(99)), deps))!.status).toBe(404);
  });

  it('lists every chain and class on request, filtered, with counts', async () => {
    const { deps } = await setUp({ n: 35, withPools: 2, onBsc: 3, gold: true });
    const all = (await (await handle(new Request('http://x/api/monitor?scope=all'), deps))!.json()) as any;
    expect(all.count).toBe(35 + 3 + 1);
    expect(all.coverage.byNetwork.bsc).toMatchObject({ name: 'BNB Chain', tokens: 3, market: 0 });
    expect(all.coverage.byNetwork.eth).toMatchObject({ name: 'Ethereum', tokens: 1, market: 1 });
    expect(all.coverage.byClass.commodities).toMatchObject({ tokens: 1, market: 1 });
    expect(all.tokens[0]).toMatchObject({ key: expect.any(String), network: expect.any(String), status: 'flagged' });
    expect(all.tokens[0].reserveUsd).toBe(500_000);

    const gold = (await (await handle(new Request('http://x/api/monitor?class=commodities'), deps))!.json()) as any;
    expect(gold.tokens.map((t: any) => t.key)).toEqual(['eth:0xgold']);
    const market = (await (await handle(
      new Request('http://x/api/monitor?network=solana,bsc&market=1'),
      deps,
    ))!.json()) as any;
    expect(market.tokens.map((t: any) => t.network)).toEqual(['solana', 'solana']);
  });

  it('shows one token on another chain: its pools, and nothing read from Solana', async () => {
    const { deps } = await setUp({ n: 3, withPools: 3, onBsc: 2 });
    const res = await handle(new Request(`http://x/api/monitor/token/bsc/${evmOf(1).toLowerCase()}`), deps);
    expect(res!.status).toBe(200);
    const body = (await res!.json()) as any;
    expect(body.token.mint).toBe(evmOf(1));
    expect(body.pools).toEqual([]);
    expect(body.solana).toBeNull();
    expect((await handle(new Request('http://x/api/monitor/token/bsc/0xnothere'), deps))!.status).toBe(404);
  });
});
