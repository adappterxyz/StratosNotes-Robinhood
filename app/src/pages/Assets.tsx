/**
 * Assets: can this asset be sold if a note needs it? The collateral monitor (services/monitor), shown only for the
 * tokens notes.markets notes use (services/monitor/src/covered.ts): Robinhood's stock tokens on Robinhood Chain,
 * Binance's bStocks on BNB Chain, Coinbase's stocks on Base and xStocks on Solana. For each: how much its pools on that
 * chain hold, what selling a position would cost, how concentrated its holders are, and whether its prices agree.
 *
 * A flag means "review this before pledging it"; no flag is not an approval. Whatever the monitor could not check is
 * shown as not checked, never as clear. Everything comes from GET /api/monitor?scope=all, read from CoinGecko.
 */
import { Fragment, useEffect, useMemo, useState } from 'react';
import { ExternalLink } from 'lucide-react';

type AssetClass = 'stocks' | 'etfs' | 'commodities' | 'treasuries';
type Status = 'flagged' | 'unknown' | 'none';

interface Row {
  key: string;
  id: string;
  symbol: string;
  name: string;
  image: string | null;
  network: string;
  address: string;
  classes: AssetClass[];
  /** What notes do with the token. */
  uses: ('underlying' | 'collateral')[] | null;
  price: number | null;
  priceUpdatedAt: number | null;
  marketCap: number | null;
  poolPrice: number | null;
  reserveUsd: number | null;
  volume24h: number | null;
  trades24h: number | null;
  mainPool: { name: string; dex: string } | null;
  poolsReadAt: number | null;
  holders: { count: number | null; top10: number | null; at: number } | null;
  status: Status;
  flags: Array<{ id: string; label: string; why: string }>;
  gaps: string[];
  impactPct: number | null;
  maxSaleUsd: number | null;
  gapPct: number | null;
}

interface Listing {
  asOf: number;
  source: string;
  thresholds: {
    positionUsd: number;
    maxImpactPct: number;
    minReserveUsd: number;
    maxTop10Pct: number;
    maxGapPct: number;
  };
  networks: Record<string, string>;
  coverage: {
    tokens: number;
    coins: number;
    poolsRead: number;
    market: number;
    holdersRead: number;
    quotesReadAt: number | null;
    byNetwork: Record<string, { name: string; tokens: number; read: number; market: number; flagged: number }>;
    byClass: Record<string, { tokens: number; market: number; flagged: number }>;
  };
  budget: { day: string; used: number; limit: number };
  lastError: { at: number; message: string } | null;
  count: number;
  tokens: Row[];
}

interface TokenDetail {
  pools: Array<{
    address: string;
    name: string;
    dex: string;
    reserveUsd: number;
    volume24h: number;
    trades24h: number;
  }> | null;
  poolsError: string | null;
  solana: {
    controls: {
      program: string;
      mintAuthority: string | null;
      freezeAuthority: string | null;
      permanentDelegate: string | null;
      pauseAuthority: string | null;
      paused: boolean | null;
      transferHook: string | null;
      uiMultiplier: number | null;
    } | null;
    error: string | null;
  } | null;
}

const CLASSES: Array<{ id: AssetClass; label: string }> = [
  { id: 'stocks', label: 'Stocks' },
  { id: 'etfs', label: 'ETFs' },
  { id: 'commodities', label: 'Gold & commodities' },
  { id: 'treasuries', label: 'Treasuries' },
];
const CLASS_LABEL: Record<AssetClass, string> = {
  stocks: 'Stock',
  etfs: 'ETF',
  commodities: 'Commodity',
  treasuries: 'Treasury',
};
type Show = 'all' | 'flagged' | 'clear' | 'unchecked';
const SHOW: Array<{ id: Show; label: string; status?: Status }> = [
  { id: 'all', label: 'All' },
  { id: 'flagged', label: 'Flagged', status: 'flagged' },
  { id: 'clear', label: 'No flags', status: 'none' },
  { id: 'unchecked', label: 'Not fully checked', status: 'unknown' },
];
const POSITIONS = [1_000, 10_000, 100_000, 1_000_000];
const PAGE = 100;

const usd = (n: number | null | undefined) =>
  n == null
    ? '–'
    : n >= 1e9
      ? `$${(n / 1e9).toFixed(2)}B`
      : n >= 1e6
        ? `$${(n / 1e6).toFixed(2)}M`
        : n >= 1e3
          ? `$${(n / 1e3).toFixed(1).replace('.0', '')}k`
          : `$${n.toFixed(n < 10 ? 2 : 0)}`;
const pct = (n: number | null | undefined) => (n == null ? '–' : `${n.toFixed(Math.abs(n) < 10 ? 1 : 0)}%`);
const ago = (t: number | null | undefined, now: number) => {
  if (!t) return 'never';
  const s = Math.max(0, now - t);
  return s < 3_600
    ? `${Math.round(s / 60)} min ago`
    : s < 2 * 86_400
      ? `${Math.round(s / 3_600)} h ago`
      : `${Math.round(s / 86_400)} days ago`;
};
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const geckoTerminal = (r: Pick<Row, 'network' | 'address'>) =>
  `https://www.geckoterminal.com/${r.network}/tokens/${encodeURIComponent(r.address)}`;

export default function Assets() {
  const [position, setPosition] = useState(10_000);
  const [marketOnly, setMarketOnly] = useState(false);
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [net, setNet] = useState('all');
  const [classes, setClasses] = useState<Set<AssetClass>>(new Set());
  const [show, setShow] = useState<Show>('all');
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setLoading(true);
    const params = new URLSearchParams({ scope: 'all', covered: '1', position: String(position) });
    if (marketOnly) params.set('market', '1');
    fetch(`/api/monitor?${params}`)
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body?.error ?? `HTTP ${r.status}`);
        return body as Listing;
      })
      .then((d) => live && (setData(d), setError(null)))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [position, marketOnly]);

  useEffect(() => setLimit(PAGE), [net, classes, show, q, marketOnly, position]);

  const matches = (r: Row, ignoreShow = false) => {
    if (net !== 'all' && r.network !== net) return false;
    if (classes.size && !r.classes.some((c) => classes.has(c))) return false;
    if (!ignoreShow && show !== 'all' && r.status !== SHOW.find((s) => s.id === show)!.status) return false;
    const s = q.trim().toLowerCase();
    if (s && !`${r.symbol} ${r.name} ${r.address}`.toLowerCase().includes(s)) return false;
    return true;
  };
  const rows = useMemo(() => (data?.tokens ?? []).filter((r) => matches(r)), [data, net, classes, show, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const counts = useMemo(() => {
    const c: Record<Show, number> = { all: 0, flagged: 0, clear: 0, unchecked: 0 };
    for (const r of data?.tokens ?? [])
      if (matches(r, true)) {
        c.all++;
        c[SHOW.find((s) => s.status === r.status)!.id]++;
      }
    return c;
  }, [data, net, classes, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const networks = useMemo(() => {
    const by = data?.coverage.byNetwork ?? {};
    return Object.entries(by)
      .filter(([, v]) => (marketOnly ? v.market : v.tokens) > 0)
      .sort((a, b) => b[1].market - a[1].market || b[1].tokens - a[1].tokens);
  }, [data, marketOnly]);
  const toggle = (c: AssetClass) =>
    setClasses((s) => {
      const n = new Set(s);
      if (n.has(c)) n.delete(c);
      else n.add(c);
      return n;
    });
  const now = data?.asOf ?? Math.floor(Date.now() / 1000);
  const cov = data?.coverage;
  const th = data?.thresholds;

  return (
    <main className="page assets">
      <div className="page-head">
        <div>
          <h1>Assets</h1>
          <p>
            Can this asset be sold if a note needs it? Every token a note on notes.markets is written on or takes as
            collateral, on the chain it is used on. Before you pledge one, or buy a note backed by one, see how much its
            pools on that chain hold, what selling {usd(position)} of it would cost, who holds it, and whether its
            prices agree.
          </p>
        </div>
      </div>

      {cov && (
        <p className="small muted as-cover" data-coverage>
          {cov.tokens.toLocaleString('en-US')} tokens notes use, on {Object.keys(cov.byNetwork).length} chains ·{' '}
          {cov.market.toLocaleString('en-US')} with a market · {cov.poolsRead.toLocaleString('en-US')} pools read ·{' '}
          {cov.holdersRead.toLocaleString('en-US')} holder snapshots · prices read {ago(cov.quotesReadAt, now)}
        </p>
      )}

      <div className="mk-bar">
        <div className="seg" role="radiogroup" aria-label="Show">
          {SHOW.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={show === s.id}
              className={show === s.id ? 'active' : ''}
              onClick={() => setShow(s.id)}
            >
              {s.label}
              {data && <span className="num dim">{counts[s.id].toLocaleString('en-US')}</span>}
            </button>
          ))}
        </div>
        <label className="as-pos small">
          Position to sell
          <select aria-label="Position to sell" value={position} onChange={(e) => setPosition(Number(e.target.value))}>
            {POSITIONS.map((p) => (
              <option key={p} value={p}>
                {usd(p)}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="filters as-nets" role="radiogroup" aria-label="Chain">
        {[
          ['all', { name: 'All chains', market: cov?.market ?? 0, tokens: cov?.tokens ?? 0 }] as const,
          ...networks,
        ].map(([key, v]) => (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={net === key}
            className={`chip ${net === key ? 'on' : ''}`}
            data-network={key}
            onClick={() => setNet(key)}
          >
            {v.name}
            {data && <span className="num dim"> {(marketOnly ? v.market : v.tokens).toLocaleString('en-US')}</span>}
          </button>
        ))}
      </div>
      <div className="filters" role="group" aria-label="Asset class">
        {CLASSES.filter((c) => !cov || (cov.byClass[c.id]?.tokens ?? 0) > 0).map((c) => (
          <button
            key={c.id}
            className={`chip ${classes.has(c.id) ? 'on' : ''}`}
            aria-pressed={classes.has(c.id)}
            onClick={() => toggle(c.id)}
          >
            {c.label}
          </button>
        ))}
        <label className="chip as-toggle">
          <input type="checkbox" checked={marketOnly} onChange={(e) => setMarketOnly(e.target.checked)} /> Only with a
          market
        </label>
        <input
          type="search"
          aria-label="Search"
          placeholder="Search TSLA, SPY, an address…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>

      {error && (
        <div className="notice err" role="alert">
          Could not load the monitor: {error}
        </div>
      )}
      {data?.lastError && now - data.lastError.at < 3_600 && (
        <div className="notice" role="status">
          The last refresh failed {ago(data.lastError.at, now)}; figures may be older than usual.
        </div>
      )}

      {!data && loading ? (
        <div className="empty" aria-busy="true">
          Loading the monitor…
        </div>
      ) : rows.length === 0 && data ? (
        <div className="empty">
          <strong>No assets match these filters.</strong>
          <span className="small">
            {marketOnly ? 'Tokens with no usable pool are hidden: untick "Only with a market" to see them.' : ''}
          </span>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="t as-table" aria-busy={loading}>
            <thead>
              <tr>
                <th scope="col">Asset</th>
                <th scope="col">Chain</th>
                <th scope="col" className="r">
                  In pools
                </th>
                <th scope="col" className="r">
                  Traded 24 h
                </th>
                <th scope="col" className="r" title={`Estimated loss on selling ${usd(position)} into its pools`}>
                  Loss on {usd(position)}
                </th>
                <th
                  scope="col"
                  className="r"
                  title={`The largest sale estimated to lose no more than ${th?.maxImpactPct ?? 2}%`}
                >
                  Sellable at {th?.maxImpactPct ?? 2}%
                </th>
                <th scope="col" className="r" title="Share of supply held by the ten largest accounts">
                  Top 10
                </th>
                <th scope="col">Flags</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, limit).map((r) => (
                <Fragment key={r.key}>
                  <tr
                    className={`as-row ${open === r.key ? 'open' : ''}`}
                    data-status={r.status}
                    onClick={() => setOpen(open === r.key ? null : r.key)}
                    aria-expanded={open === r.key}
                  >
                    <td>
                      <span className="as-asset">
                        {r.image ? (
                          <img src={r.image} alt="" width={20} height={20} loading="lazy" />
                        ) : (
                          <span className="as-noimg" />
                        )}
                        <span>
                          <b>{r.symbol}</b> <span className="small muted">{r.name}</span>
                          <span className="as-tags">
                            {r.classes.map((c) => (
                              <span key={c} className="tag">
                                {CLASS_LABEL[c]}
                              </span>
                            ))}
                            {r.uses?.map((u) => (
                              <span
                                key={u}
                                className="tag"
                                title={u === 'underlying' ? 'Notes are written on it' : 'Notes take it as collateral'}
                              >
                                {u === 'underlying' ? 'Underlying' : 'Collateral'}
                              </span>
                            ))}
                          </span>
                        </span>
                      </span>
                    </td>
                    <td>
                      <span className="tag chain">{data?.networks[r.network] ?? r.network}</span>
                    </td>
                    <td className="r num">{r.reserveUsd == null ? 'not read' : usd(r.reserveUsd)}</td>
                    <td className="r num">{usd(r.volume24h)}</td>
                    <td className="r num">{r.reserveUsd ? pct(r.impactPct) : '–'}</td>
                    <td className="r num">{r.reserveUsd ? usd(r.maxSaleUsd) : '–'}</td>
                    <td className="r num">{pct(r.holders?.top10)}</td>
                    <td>
                      <span className="as-flags">
                        {r.flags.map((f) => (
                          <span key={f.id} className="pill defaulted" title={f.why}>
                            {f.label}
                          </span>
                        ))}
                        {!r.flags.length && r.status === 'none' && <span className="pill live">No flags</span>}
                        {!r.flags.length && r.status === 'unknown' && (
                          <span className="pill plain">Not fully checked</span>
                        )}
                      </span>
                    </td>
                  </tr>
                  {open === r.key && (
                    <tr className="as-detail">
                      <td colSpan={8}>
                        <Detail row={r} now={now} networks={data?.networks ?? {}} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
          {rows.length > limit && (
            <button className="btn mt-14" onClick={() => setLimit(limit + PAGE * 4)}>
              Show more ({(rows.length - limit).toLocaleString('en-US')} left)
            </button>
          )}
        </div>
      )}

      <div className="as-notes xs muted mt-14">
        <p>
          A flag means review this before pledging it; no flag is not an approval. Thin liquidity: selling the position
          would lose more than {th?.maxImpactPct ?? 2}% (pools treated as one constant-product pool, a screen and not a
          quote). No usable pool: under {usd(th?.minReserveUsd ?? 1_000)} in pools on that chain. Concentrated: the ten
          largest accounts hold {th?.maxTop10Pct ?? 80}% or more. Price gap: the pool price is more than{' '}
          {th?.maxGapPct ?? 2}% from the quoted price. Each chain is checked on its own: the same asset can be liquid on
          one chain and unsellable on another.
        </p>
        {data && (
          <p>
            {data.source} Refreshed within {data.budget.limit} CoinGecko calls a day ({data.budget.used} used today):
            tokens with a market every few hours, tokens without one every few days.
          </p>
        )}
      </div>
    </main>
  );
}

function Detail({ row: r, now, networks }: { row: Row; now: number; networks: Record<string, string> }) {
  const [d, setD] = useState<TokenDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => {
    setBusy(true);
    fetch(`/api/monitor/token/${r.network}/${encodeURIComponent(r.address)}`)
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
        setD(body as TokenDetail);
      })
      .catch((e) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const c = d?.solana?.controls;
  return (
    <div className="as-more">
      <div className="as-why">
        {r.flags.map((f) => (
          <p key={f.id}>
            <b>{f.label}.</b> {f.why}
          </p>
        ))}
        {r.gaps.length > 0 && (
          <p className="muted">Not checked: {r.gaps.map((g) => g.replace(/-/g, ' ')).join(', ')}.</p>
        )}
      </div>
      <dl className="as-facts small">
        <div>
          <dt>Quoted price</dt>
          <dd>
            {r.price == null ? '–' : `$${r.price.toLocaleString('en-US', { maximumFractionDigits: 4 })}`}{' '}
            <span className="muted">updated {ago(r.priceUpdatedAt, now)}</span>
          </dd>
        </div>
        <div>
          <dt>Pool price on {networks[r.network] ?? r.network}</dt>
          <dd>
            {r.poolPrice == null ? '–' : `$${r.poolPrice.toLocaleString('en-US', { maximumFractionDigits: 4 })}`}
            {r.gapPct != null && (
              <span className="muted">
                {' '}
                ({r.gapPct > 0 ? '+' : ''}
                {pct(r.gapPct)})
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Main pool</dt>
          <dd>
            {r.mainPool ? `${r.mainPool.name} on ${r.mainPool.dex}` : '–'}
            {r.trades24h != null && ` · ${r.trades24h} swaps in 24 h`}
          </dd>
        </div>
        <div>
          <dt>Holders</dt>
          <dd>
            {r.holders?.count != null ? r.holders.count.toLocaleString('en-US') : '–'}
            {r.holders && <span className="muted"> · snapshot read {ago(r.holders.at, now)}</span>}
          </dd>
        </div>
        <div>
          <dt>Address</dt>
          <dd>
            <code title={r.address}>{short(r.address)}</code>{' '}
            <a href={geckoTerminal(r)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
              pools <ExternalLink className="i" />
            </a>{' '}
            <a
              href={`https://www.coingecko.com/en/coins/${r.id}`}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
            >
              CoinGecko <ExternalLink className="i" />
            </a>
          </dd>
        </div>
        <div>
          <dt>Pools read</dt>
          <dd>{ago(r.poolsReadAt, now)}</dd>
        </div>
      </dl>
      {!d && (
        <button
          className="btn sm"
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            load();
          }}
        >
          {busy ? 'Reading…' : r.network === 'solana' ? 'Read every pool and the mint’s controls' : 'Read every pool'}
        </button>
      )}
      {err && <p className="notice err">{err}</p>}
      {d && (
        <div className="as-pools">
          {d.poolsError && <p className="muted small">{d.poolsError}</p>}
          {d.pools && (
            <table className="t">
              <thead>
                <tr>
                  <th>Pool</th>
                  <th>Exchange</th>
                  <th className="r">Holds</th>
                  <th className="r">Traded 24 h</th>
                  <th className="r">Swaps 24 h</th>
                </tr>
              </thead>
              <tbody>
                {d.pools.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      No pools tracked on this chain.
                    </td>
                  </tr>
                )}
                {d.pools.slice(0, 10).map((p) => (
                  <tr key={p.address}>
                    <td>{p.name}</td>
                    <td>{p.dex}</td>
                    <td className="r num">{usd(p.reserveUsd)}</td>
                    <td className="r num">{usd(p.volume24h)}</td>
                    <td className="r num">{p.trades24h}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {c && (
            <p className="small">
              Mint ({c.program}): mint authority {c.mintAuthority ? 'set' : 'none'}, freeze authority{' '}
              {c.freezeAuthority ? 'set' : 'none'}
              {c.permanentDelegate && ', a permanent delegate that can move any holder’s tokens'}
              {c.pauseAuthority && `, a pause authority${c.paused ? ' (paused now)' : ''}`}
              {c.transferHook && ', a transfer hook'}
              {c.uiMultiplier != null && c.uiMultiplier !== 1 && `, balances shown × ${c.uiMultiplier}`}.
            </p>
          )}
          {d.solana?.error && <p className="muted small">Solana read failed: {d.solana.error}</p>}
        </div>
      )}
    </div>
  );
}
