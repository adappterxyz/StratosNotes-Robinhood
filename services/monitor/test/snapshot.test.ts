import { describe, expect, it } from 'vitest';
import { CoinGecko } from '../src/coingecko';
import { emptyState, SCHEDULE, tick } from '../src/snapshot';
import { handle } from '../src/http';

const NOW = 1_800_000_000;
const mintOf = (i: number) => `Mint${String(i).padStart(4, '0')}${'1'.repeat(36)}`;

/** A CoinGecko stand-in: `n` stock tokens on Solana, the first `withPools` of them with pools. */
function fake(n: number, withPools: number) {
  const calls: string[] = [];
  const f = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v3', '');
    calls.push(path);
    const body = (() => {
      if (path === '/coins/markets') {
        if (url.searchParams.get('category') !== 'tokenized-stock' || url.searchParams.get('page') !== '1') return [];
        return Array.from({ length: n }, (_, i) => ({ id: `coin-${i}`, symbol: `s${i}x`, name: `Stock ${i}`, image: null, current_price: 100, total_volume: 1000, market_cap: 1e6, last_updated: new Date((NOW - 30) * 1000).toISOString() }));
      }
      if (path === '/coins/list') return [...Array.from({ length: n }, (_, i) => ({ id: `coin-${i}`, platforms: { solana: mintOf(i) } })), { id: 'other', platforms: { ethereum: '0x1' } }];
      if (path.includes('/tokens/multi/')) {
        const mints = path.split('/tokens/multi/')[1]!.split(',');
        const have = mints.filter((m) => Number(m.slice(4, 8)) < withPools);
        return {
          data: have.map((m) => ({ attributes: { address: m, price_usd: '101', total_reserve_in_usd: '500000', volume_usd: { h24: '90000' } }, relationships: { top_pools: { data: [{ id: `solana_P${m}` }] } } })),
          included: have.map((m) => ({ id: `solana_P${m}`, type: 'pool', attributes: { address: `P${m}`, name: 'S / USDC', reserve_in_usd: '400000', volume_usd: { h24: '80000' }, transactions: { h24: { buys: 40, sells: 60, unique_traders: 30 } } }, relationships: { dex: { data: { id: 'raydium-clmm' } } } })),
        };
      }
      if (path.endsWith('/info')) return { data: { attributes: { holders: { count: 1234, distribution_percentage: { top_10: '91.5', '11_20': '3', '21_40': '2', rest: '3.5' }, last_updated: new Date((NOW - 100) * 1000).toISOString() }, mint_authority: 'yes', freeze_authority: 'yes' } } };
      return { error: 'unexpected' };
    })();
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { calls, cg: new CoinGecko({ apiKey: 'test', fetch: f }) };
}

describe('tick', () => {
  it('discovers, reads pools in batches of 30, then holders for tokens with pools, within the call limit', async () => {
    const { calls, cg } = fake(70, 40);
    const s = emptyState();
    const r = await tick(s, cg, NOW, 20);
    expect(Object.keys(s.tokens)).toHaveLength(70);
    // 2 list pages (one per category) + the mint list + 3 pool batches + 14 holder snapshots = 20
    expect(r.calls).toBe(20);
    expect(calls).toHaveLength(20);
    expect(s.calls).toBe(20);
    const all = Object.values(s.tokens);
    expect(all.every((t) => t.onchain)).toBe(true);
    expect(all.filter((t) => t.onchain!.reserveUsd > 0)).toHaveLength(40);
    expect(all.filter((t) => t.holders)).toHaveLength(14);
    expect(all.filter((t) => t.holders).every((t) => t.onchain!.reserveUsd > 0)).toBe(true);

    const r2 = await tick(s, cg, NOW + 60, 20);
    expect(r2.calls).toBe(20);
    const r3 = await tick(s, cg, NOW + 120, 20);
    expect(r3.calls).toBe(6); // the last 6 of the 40 tokens with pools
    expect((await tick(s, cg, NOW + 180, 20)).calls).toBe(0);
  });

  it('stops at the day’s budget and starts again the next day', async () => {
    const { cg } = fake(70, 40);
    const s = emptyState();
    const sched = { ...SCHEDULE, dailyCalls: 12 };
    const r = await tick(s, cg, NOW, 20, sched);
    expect(r.calls).toBe(12);
    expect((await tick(s, cg, NOW + 60, 20, sched)).calls).toBe(0);
    expect((await tick(s, cg, NOW + 86_400, 20, sched)).calls).toBeGreaterThan(0);
  });

  it('does not start discovery it cannot finish', async () => {
    const { cg } = fake(5, 5);
    const s = emptyState();
    expect((await tick(s, cg, NOW, 5)).calls).toBe(0);
    expect(s.discoveredAt).toBe(0);
  });
});

describe('GET /api/monitor', () => {
  it('lists tokens with flags and says what has not been checked', async () => {
    const { cg } = fake(35, 2);
    const s = emptyState();
    await tick(s, cg, NOW, 20);
    const mem = new Map<string, string>([['state', JSON.stringify(s)]]);
    const store = { get: async (k: string) => mem.get(k) ?? null, put: async (k: string, v: string) => void mem.set(k, v) };
    const res = await handle(new Request('http://x/api/monitor?position=50000'), { store, cg, solanaRpc: 'http://rpc.invalid', now: () => NOW + 10 });
    const body = (await res!.json()) as any;
    expect(body.coverage).toMatchObject({ tokens: 35, poolsRead: 35, holdersRead: 2, flagged: 35 });
    expect(body.thresholds.positionUsd).toBe(50_000);
    const first = body.tokens[0];
    expect(first.assessment.flags.map((f: any) => f.id)).toEqual(['thin', 'concentrated']);
    const none = body.tokens.find((t: any) => t.onchain.reserveUsd === 0);
    expect(none.assessment.flags.map((f: any) => f.id)).toEqual(['no-market']);
    expect(none.assessment.gaps.map((g: any) => g.id)).toEqual(['no-holder-data']);
    expect(await handle(new Request('http://x/api/notes'), { store, cg, solanaRpc: 'http://rpc.invalid' })).toBeNull();
    expect((await handle(new Request('http://x/api/monitor/token/' + mintOf(99)), { store, cg, solanaRpc: 'http://rpc.invalid' }))!.status).toBe(404);
  });
});
