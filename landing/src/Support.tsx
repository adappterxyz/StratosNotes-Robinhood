/**
 * /support: what notes.markets supports today, in tables. Everything here is read from packages/core (the same data
 * the app and the keeper use) and from the deployment records, so the page follows the product: a new chain, token or
 * cross-chain pair shows up on the next build without editing this file.
 */
import './notes.css';
import './support.css';
import { Wordmark } from './Wordmark';
import proof from './proof.json';
import rhXc from '../../deployments/crosschain/robinhood-testnet.json';
import baseXc from '../../deployments/crosschain/base-sepolia.json';
import bnbXc from '../../deployments/crosschain/bnb-testnet.json';
import sol from '../../deployments/solana/devnet.json';
import {
  ASSET_CLASSES,
  CASH_FAUCETS,
  CHAIN_CASH,
  CHAIN_TOKENS,
  DEFAULT_HAIRCUT,
  FEED_CATALOGUE,
  FEEDS,
  GAS_FAUCETS,
  MAX_COLLATERAL,
  MAX_GRACE_DAYS,
  MAX_OBSERVATIONS,
  MAX_UNDERLYINGS,
  NOTE_CHAINS,
  NOTE_CHAIN_IDS,
  NOTE_CHAIN_LABELS,
  NOTE_CHAIN_SHORT,
  POPULAR_UNDERLYINGS,
  PRODUCT_LABELS,
  RECEIPT_SUFFIX,
  STOCK_TOKEN_FAUCETS,
  UNPRICED_STOCKS,
  canDeliverNow,
  collateralChoices,
  deliverableToken,
  remoteCollateralChains,
  type ChainToken,
  type CollateralSymbol,
  type NoteChain,
  type ProductType,
} from '../../packages/core/src/products/params';
import {
  oracleSourcesOfCollateral,
  oracleSourcesOfFeed,
  oracleSourcesShort,
  type OracleSource,
} from '../../packages/core/src/products/oracle-sources';
import { SECOND_SOURCE_TOLERANCE_BPS, SECOND_SOURCE_TOLERANCE_CLOSED_BPS } from '../../packages/core/src/cmc';

const APP_URL = '/app/';
const ISSUE_URL = '/app/issue';
const REPO_URL = 'https://github.com/adappterxyz/StratosNotes-Robinhood';
const STRATOS_URL = 'https://stratoslab.xyz';

type XcRecord = {
  home: { chain: string; gateway: string };
  remotes: Array<{ chain: string; vault: string }>;
};
const XC: Record<string, XcRecord> = {
  'robinhood-testnet': rhXc as XcRecord,
  'base-sepolia': baseXc as XcRecord,
  'bnb-testnet': bnbXc as XcRecord,
};
const DEPLOYED = Object.fromEntries(proof.deployments.map((d) => [d.key, d]));
const explorerOf = (c: NoteChain) => DEPLOYED[c]?.explorer ?? '';

const SOL_EXPLORER = (kind: 'address' | 'tx', id: string) =>
  `https://explorer.solana.com/${kind}/${id}?cluster=${sol.solana.cluster}`;
const SolAddr = ({ id, kind = 'address' }: { id: string; kind?: 'address' | 'tx' }) => (
  <a className="mono addr" href={SOL_EXPLORER(kind, id)} target="_blank" rel="noopener">
    {id.slice(0, 4)}…{id.slice(-4)}
  </a>
);
const SOL_RUNS = sol.runs as Array<{ step: string; date: string; chain: 'solana' | 'base-sepolia'; tx: string }>;

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
function Addr({ chain, address }: { chain: NoteChain; address?: string }) {
  if (!address) return <span className="muted">not deployed</span>;
  return (
    <a className="mono addr" href={`${explorerOf(chain)}/address/${address}`} target="_blank" rel="noopener">
      {short(address)}
    </a>
  );
}
const Chips = ({ items, empty = 'None' }: { items: readonly string[]; empty?: string }) =>
  items.length ? (
    <span className="chips">
      {items.map((s) => (
        <code key={s}>{s}</code>
      ))}
    </span>
  ) : (
    <span className="muted">{empty}</span>
  );

/** The tokens a note on `chain` can pledge: in the note itself, or locked on `on`. */
const pledgeable = (chain: NoteChain, on?: NoteChain) =>
  collateralChoices(on ? { chain, collateralChain: on } : { chain })
    .map((c) => c.token)
    .filter((t): t is string => !!t);
/** What a physically settled note on `chain` delivers: [underlying, token]. */
const deliveries = (chain: NoteChain) =>
  Object.keys(FEEDS)
    .filter((s) => canDeliverNow({ chain }, s))
    .map((s) => [s, deliverableToken({ chain }, s)!.token] as const);

/** How a collateral token is priced, in plain words. */
function pricedBy(t: ChainToken): string {
  if (t.valuedAs === 'USD') return 'Counted at $1, no oracle';
  const src = t.valuedAs ? oracleSourcesOfCollateral(t.valuedAs as CollateralSymbol) : [];
  if (!src.length) return 'No price feed';
  const price = src[0];
  return (
    `${price.provider} ${t.valuedAs}/USD on ${price.chain}` +
    src
      .slice(1)
      .map((c) =>
        c.role === 'multiplier' ? `, times the token's multiplier on ${c.chain}` : `, checked against ${c.provider}`,
      )
      .join('')
  );
}

/** One row of the data-sources table: every underlying priced the same way. */
interface SourceGroup {
  key: string;
  sources: OracleSource[];
  symbols: string[];
  classes: string[];
  /** Collateral tokens valued from the same source. */
  collateral: string[];
}
const SOURCE_GROUPS: SourceGroup[] = (() => {
  const out = new Map<string, SourceGroup>();
  const group = (sources: OracleSource[]) => {
    const key = `${oracleSourcesShort(sources)}: ${sources[0].detail}`;
    const g = out.get(key) ?? { key, sources, symbols: [], classes: [], collateral: [] };
    out.set(key, g);
    return g;
  };
  for (const f of FEED_CATALOGUE) {
    const g = group(oracleSourcesOfFeed(f));
    g.symbols.push(f.symbol);
    if (!g.classes.includes(f.assetClass)) g.classes.push(f.assetClass);
  }
  for (const c of NOTE_CHAINS)
    for (const t of Object.values(CHAIN_TOKENS[c])) {
      const sources = t.valuedAs ? oracleSourcesOfCollateral(t.valuedAs as CollateralSymbol) : [];
      if (!sources.length) continue;
      const g = group(sources);
      if (!g.collateral.includes(t.token)) g.collateral.push(t.token);
    }
  return [...out.values()].sort((a, b) => b.symbols.length - a.symbols.length);
})();
const PROVIDERS = [...new Set(SOURCE_GROUPS.flatMap((g) => g.sources.map((x) => x.provider)))];
const pct = (bps: number) => `${bps / 100}%`;
const kindOf = (t: ChainToken) =>
  t.valuedAs === 'USD'
    ? 'Stablecoin'
    : t.valuedAs === 'ETH'
      ? 'Wrapped ETH'
      : t.b20
        ? 'Coinbase B20 stock, test copy'
        : t.bstock
          ? 'Binance bStock, test copy'
          : 'Robinhood stock token';
const isOurs = (t: ChainToken) => t.issuer.startsWith('notes.markets');

const CASH_NOTES: Record<NoteChain, string> = {
  'robinhood-testnet': 'Paxos can pause it or freeze an address.',
  'base-sepolia': 'Circle can pause it or blacklist an address.',
  'bnb-testnet':
    'Our own test dollar: BNB Chain testnet has no public stablecoin faucet. It has no value and stands in for a real stablecoin.',
};

const PRODUCT_NOTES: Record<ProductType, string> = {
  fcn: 'A fixed coupon on every observation. Can end early on an autocall. Principal is at risk below the knock-in barrier.',
  'reverse-convertible':
    'A fixed coupon and no early exit. Below the barrier at maturity, holders get the underlying or its value instead of par.',
  phoenix:
    'A coupon whenever the underlying holds its coupon barrier, with memory of missed ones. Can autocall. Knock-in at maturity.',
  snowball: 'The coupon accrues each period and is paid in full on autocall, or at maturity if above the strike.',
  ppn: 'A set share of principal back at maturity whatever the underlying does, plus a share of any rise.',
};

const links: Array<[string, string]> = [
  ['#chains', 'Chains'],
  ['#cash', 'Stablecoins'],
  ['#collateral', 'Collateral'],
  ['#underlyings', 'Underlyings'],
  ['#sources', 'Data sources'],
  ['#notes', 'Note types'],
  ['#contracts', 'Contracts'],
];

export default function Support() {
  const updated = new Date(proof.generatedAt).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const routes = NOTE_CHAINS.reduce((n, c) => n + remoteCollateralChains(c).length, 0);
  const collateralTokens = NOTE_CHAINS.flatMap((c) =>
    Object.values(CHAIN_TOKENS[c])
      .filter((t) => t.valuedAs && pledgeable(c).includes(t.token))
      .map((t) => ({ chain: c, t })),
  );

  return (
    <div className="sn-root sup">
      <header className="nav scrolled">
        <div className="nav-inner">
          <a className="brand" href="/" aria-label="notes.markets home">
            <Wordmark />
          </a>
          <nav className="nav-links" aria-label="On this page">
            {links.map(([h, t]) => (
              <a key={h} href={h}>
                {t}
              </a>
            ))}
          </nav>
          <div className="nav-cta">
            <a href={APP_URL} className="btn btn-primary">
              Launch app
            </a>
          </div>
        </div>
      </header>

      <main id="top">
        <section className="sup-hero">
          <div className="wrap">
            <span className="badge">
              <i />
              Testnet · as of {updated}
            </span>
            <h1>What notes.markets supports</h1>
            <p className="sub">
              Where a note can run, what it settles in, what it can be written on and what can back it. Every token here
              is a test token with no value.
            </p>
            <dl className="sup-stats">
              <div>
                <dt>Note chains</dt>
                <dd>{NOTE_CHAINS.length}</dd>
              </div>
              <div>
                <dt>Underlyings</dt>
                <dd>{FEED_CATALOGUE.length}</dd>
              </div>
              <div>
                <dt>Collateral tokens</dt>
                <dd>{collateralTokens.length}</dd>
              </div>
              <div>
                <dt>Cross-chain collateral routes</dt>
                <dd>{routes}</dd>
              </div>
            </dl>
          </div>
        </section>

        <section id="chains">
          <div className="wrap">
            <div className="section-head">
              <span className="eyebrow">Overview</span>
              <h2>One row per chain a note can run on.</h2>
              <p>
                A note is issued, subscribed, observed and paid on one chain. Its collateral sits in the note, or stays
                locked on another chain and is carried by Chainlink CCIP.
              </p>
            </div>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Notes run on</th>
                    <th scope="col">Settles in</th>
                    <th scope="col">Collateral held in the note</th>
                    <th scope="col">Collateral locked on another chain</th>
                    <th scope="col">Delivered at maturity</th>
                  </tr>
                </thead>
                <tbody>
                  {NOTE_CHAINS.map((c) => (
                    <tr key={c}>
                      <th scope="row">
                        {NOTE_CHAIN_LABELS[c]}
                        <small>Chain ID {NOTE_CHAIN_IDS[c]}</small>
                      </th>
                      <td>
                        <Chips items={[CHAIN_CASH[c].token]} />
                        <small>{CHAIN_TOKENS[c][CHAIN_CASH[c].token]?.issuer}</small>
                      </td>
                      <td>
                        <Chips items={pledgeable(c)} />
                      </td>
                      <td>
                        {remoteCollateralChains(c).map((a) => (
                          <div key={a} className="sup-group">
                            <small>On {NOTE_CHAIN_SHORT[a]}</small>
                            <Chips items={pledgeable(c, a)} />
                          </div>
                        ))}
                      </td>
                      <td>
                        <Chips items={deliveries(c).map(([s, t]) => (s === t ? s : `${s} as ${t}`))} />
                        <small>Any other underlying settles in {CHAIN_CASH[c].token}.</small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="sup-foot">
              Underlyings are the same on every chain: all {FEED_CATALOGUE.length} prices below. A suffix names where a
              token is locked: <code>.{RECEIPT_SUFFIX['robinhood-testnet']}</code> Robinhood Chain,{' '}
              <code>.{RECEIPT_SUFFIX['base-sepolia']}</code> Base, <code>.{RECEIPT_SUFFIX['bnb-testnet']}</code> BNB
              Chain.
            </p>

            <h3 className="sup-h3" id="solana">
              Solana
            </h3>
            <p className="sup-lead">
              Solana is the fourth chain, on devnet. Notes do not run there: it is where collateral is held and where
              investors pay from. A vault locks tokenized stocks on Solana to back a note on Base, and a Solana wallet
              can buy a note on Base with USDC and be paid in USDC on Solana.
            </p>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Part</th>
                    <th scope="col">Status</th>
                    <th scope="col">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">Collateral vault on Solana</th>
                    <td>
                      <span className="tag ok">Deployed on devnet</span>
                    </td>
                    <td>
                      Program <SolAddr id={sol.solana.program} />. Holds Token-2022 tokens, the standard xStocks are
                      issued under.
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Gateway for Solana collateral</th>
                    <td>
                      <span className="tag ok">Deployed on {NOTE_CHAIN_SHORT['base-sepolia']}</span>
                    </td>
                    <td>
                      <Addr chain="base-sepolia" address={sol.home.gateway} />, connected to the vault by Chainlink
                      CCIP. Robinhood Chain and BNB Chain have CCIP lanes to Solana too and are not wired yet.
                    </td>
                  </tr>
                  {Object.entries(sol.tokens).map(([sym, t]) => (
                    <tr key={sym}>
                      <th scope="row">
                        Test token <code>{sym}</code>
                      </th>
                      <td>
                        <span className="tag ok">Registered</span>
                      </td>
                      <td>
                        Our own test copy of an xStock (<SolAddr id={t.mint} />, {t.program}, {t.decimals} decimals).
                        Locked, it appears on Base as <code>{t.receiptSymbol}</code>{' '}
                        <Addr chain="base-sepolia" address={t.receipt} />.
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <th scope="row">Lock and release between Solana and Base</th>
                    <td>
                      <span className={`tag${SOL_RUNS.length ? ' ok' : ''}`}>{sol.runStatus}</span>
                    </td>
                    <td>
                      {SOL_RUNS.map((r) => (
                        <div key={r.tx}>
                          {r.step}:{' '}
                          {r.chain === 'solana' ? (
                            <SolAddr kind="tx" id={r.tx} />
                          ) : (
                            <a
                              className="mono addr"
                              href={`${explorerOf('base-sepolia')}/tx/${r.tx}`}
                              target="_blank"
                              rel="noopener"
                            >
                              {short(r.tx)}
                            </a>
                          )}
                        </div>
                      ))}
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Pledging Solana tokens in the app</th>
                    <td>
                      <span className="tag ok">On testnet</span>
                    </td>
                    <td>
                      For a note on Base Sepolia, the issue wizard offers Solana devnet as where the collateral sits.
                      You lock the tokens with a Solana wallet (Phantom, Solflare or Backpack) and name the Solana
                      address they come back to. A whole note has been run on a copy of Base Sepolia, not yet on the
                      live testnet.
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Keeper checks</th>
                    <td>
                      <span className="tag ok">On testnet</span>
                    </td>
                    <td>
                      The keeper sends released collateral back to Solana, and every five minutes checks that the vault
                      holds what the receipts on Base claim. A bot pays out what arrives on Solana within a couple of
                      minutes; anyone can do the same from the app.
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Pricing xStocks</th>
                    <td>
                      <span className="tag ok">On testnet</span>
                    </td>
                    <td>
                      The keeper values an xStock as Chainlink's share price times the token's multiplier, which it
                      reads from the token on Solana. A second price source that must agree is not built yet, and
                      Chainlink prices xStocks directly only through Data Streams.
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Investing from a Solana wallet</th>
                    <td>
                      <span className="tag ok">Deployed on devnet</span>
                    </td>
                    <td>
                      Program <SolAddr id={sol.access.program} /> on Solana takes USDC and holds the investor&apos;s
                      position; on Base a hub <Addr chain="base-sepolia" address={sol.access.home.hub} /> subscribes to
                      the note for them, and claims are paid in USDC on Solana or to a Base address. The Base side has
                      run on a copy of Base Sepolia through Chainlink&apos;s router. No subscription has crossed on the
                      live testnet yet.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section id="cash" className="sup-alt">
          <div className="wrap">
            <div className="section-head">
              <span className="eyebrow">Stablecoins</span>
              <h2>Each chain settles in one dollar token.</h2>
              <p>Subscriptions, coupons and redemptions on a chain are all paid in that chain's token.</p>
            </div>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Token</th>
                    <th scope="col">Chain</th>
                    <th scope="col">Issued by</th>
                    <th scope="col">Contract</th>
                    <th scope="col">Where to get it</th>
                    <th scope="col">Good to know</th>
                  </tr>
                </thead>
                <tbody>
                  {NOTE_CHAINS.map((c) => {
                    const t = CHAIN_TOKENS[c][CHAIN_CASH[c].token];
                    return (
                      <tr key={c}>
                        <th scope="row">
                          <code>{t.token}</code>
                          <small>
                            {t.name} · {t.decimals} decimals
                          </small>
                        </th>
                        <td>{NOTE_CHAIN_LABELS[c]}</td>
                        <td>{t.issuer}</td>
                        <td>
                          <Addr chain={c} address={t.address} />
                        </td>
                        <td>
                          {CASH_FAUCETS[c] ? (
                            <a href={CASH_FAUCETS[c]} target="_blank" rel="noopener">
                              {isOurs(t) ? 'notes.markets faucet' : `${t.issuer} faucet`}
                            </a>
                          ) : (
                            <span className="muted">No faucet</span>
                          )}
                          <small>
                            Gas:{' '}
                            {GAS_FAUCETS[c].map((u, i) => (
                              <span key={u}>
                                {i > 0 && ', '}
                                <a href={u} target="_blank" rel="noopener">
                                  {new URL(u).hostname.replace(/^www\./, '')}
                                </a>
                              </span>
                            ))}
                          </small>
                        </td>
                        <td>{CASH_NOTES[c]}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="sup-foot">
              A dollar token locked on another chain can also back a note as collateral (for example{' '}
              <code>USDC.base</code> behind a Robinhood Chain note), but a note is always paid in its own chain's token.
            </p>
          </div>
        </section>

        <section id="collateral">
          <div className="wrap">
            <div className="section-head">
              <span className="eyebrow">Collateral</span>
              <h2>What an issuer can lock behind a note.</h2>
              <p>
                Up to {MAX_COLLATERAL} tokens per note. Each counts toward the note's collateral ratio at a share of its
                value, which the issuer can set lower than the default shown.
              </p>
            </div>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Token</th>
                    <th scope="col">Lives on</th>
                    <th scope="col">What it is</th>
                    <th scope="col">Priced by</th>
                    <th scope="col" className="r">
                      Counts at
                    </th>
                    <th scope="col">Backs notes on other chains as</th>
                    <th scope="col">Contract</th>
                  </tr>
                </thead>
                <tbody>
                  {collateralTokens.map(({ chain, t }) => (
                    <tr key={`${chain}:${t.token}`}>
                      <th scope="row">
                        <code>{t.token}</code>
                        <small>{t.name}</small>
                      </th>
                      <td>{NOTE_CHAIN_SHORT[chain]}</td>
                      <td>{kindOf(t)}</td>
                      <td>{pricedBy(t)}</td>
                      <td className="r num">{DEFAULT_HAIRCUT[t.valuedAs as CollateralSymbol]}%</td>
                      <td>
                        <code>
                          {t.token}.{RECEIPT_SUFFIX[chain]}
                        </code>
                      </td>
                      <td>
                        <Addr chain={chain} address={t.address} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="sup-notes">
              <li>
                <b>Test copies.</b> Coinbase's B20 stocks exist only on Base mainnet and Binance's bStocks only on BNB
                Chain mainnet. On testnet notes.markets runs its own copies with the same symbols, decimals and
                multipliers, so moving to the real tokens is a change of address. Get them from the faucets on{' '}
                <a href={STOCK_TOKEN_FAUCETS['base-sepolia']} target="_blank" rel="noopener">
                  Base Sepolia
                </a>{' '}
                and{' '}
                <a href={STOCK_TOKEN_FAUCETS['bnb-testnet']} target="_blank" rel="noopener">
                  BNB Chain testnet
                </a>
                . Robinhood's stock tokens come from{' '}
                <a href={STOCK_TOKEN_FAUCETS['robinhood-testnet']} target="_blank" rel="noopener">
                  Robinhood's own faucet
                </a>
                .
              </li>
              <li>
                <b>bStock prices.</b> Chainlink publishes no price for a bStock, so bStock collateral is valued at the
                token's own price from Atlas on BNB Chain, around the clock. No Atlas price is used unless CoinMarketCap
                agrees with it: see <a href="#sources">data sources</a>.
              </li>
              <li>
                <b>Splits and dividends.</b> No stock token changes your balance in a split. Each has a multiplier, the
                shares one token stands for, which the issuer raises on a split or a reinvested dividend. Chainlink's
                stock prices here are of Robinhood's tokens with that multiplier included, so a split does not move a
                note's start price or barrier. A note that pays in Coinbase's or Binance's token reads both multipliers
                at the final check, so you receive the shares owed. A price check waits while an issuer is applying a
                split or dividend. Mergers, delistings and spin-offs are not handled yet.
              </li>
              <li>
                <b>Not accepted.</b> {UNPRICED_STOCKS.join(', ')} on Robinhood Chain has no Chainlink price the keeper
                can read, so it cannot be pledged or delivered. There is no wrapped ETH or BTC collateral on BNB Chain
                testnet.
              </li>
              <li>
                <b>If the issuer misses a payment</b> and does not cure it within the grace period (0 to{' '}
                {MAX_GRACE_DAYS} days, set per note), the note defaults and the collateral goes to holders, up to what
                they are owed or in full, as the note's terms say.
              </li>
            </ul>

            <h3 className="sup-h3">Cross-chain routes</h3>
            <p className="sup-lead">
              Every pair of chains is wired in both directions. The token stays in a vault on its own chain; Chainlink
              CCIP tells the note about the lock and carries the release back. Each message takes about 20 minutes.
            </p>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Note runs on</th>
                    {NOTE_CHAINS.map((a) => (
                      <th key={a} scope="col">
                        Collateral on {NOTE_CHAIN_SHORT[a]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {NOTE_CHAINS.map((home) => (
                    <tr key={home}>
                      <th scope="row">
                        {NOTE_CHAIN_SHORT[home]}
                        <small>
                          Gateway <Addr chain={home} address={XC[home]?.home.gateway} />
                        </small>
                      </th>
                      {NOTE_CHAINS.map((asset) => {
                        const vault = XC[home]?.remotes.find((r) => r.chain === asset)?.vault;
                        return (
                          <td key={asset} data-h={`Collateral on ${NOTE_CHAIN_SHORT[asset]}`}>
                            {home === asset ? (
                              <>
                                <span className="tag ok">In the note</span>
                                <small>{pledgeable(home).length} tokens, no message needed</small>
                              </>
                            ) : (
                              <>
                                <span className={`tag${vault ? ' ok' : ''}`}>
                                  {vault ? 'Live via CCIP' : 'Not wired'}
                                </span>
                                <small>
                                  {pledgeable(home, asset).length} tokens
                                  {vault && (
                                    <>
                                      {' '}
                                      · vault <Addr chain={asset} address={vault} />
                                    </>
                                  )}
                                </small>
                              </>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section id="underlyings" className="sup-alt">
          <div className="wrap">
            <div className="section-head">
              <span className="eyebrow">Underlyings</span>
              <h2>{FEED_CATALOGUE.length} prices a note can be written on.</h2>
              <p>
                The same list on every chain. A note can follow one underlying or the worst of up to {MAX_UNDERLYINGS},
                with up to {MAX_OBSERVATIONS} observation dates. Most often used: {POPULAR_UNDERLYINGS.join(', ')}.
              </p>
            </div>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Class</th>
                    <th scope="col" className="r">
                      Count
                    </th>
                    <th scope="col">Price read from</th>
                    <th scope="col">Symbols</th>
                  </tr>
                </thead>
                <tbody>
                  {ASSET_CLASSES.map((cls) => {
                    const feeds = FEED_CATALOGUE.filter((f) => f.assetClass === cls);
                    const sources = [...new Set(feeds.map((f) => oracleSourcesShort(oracleSourcesOfFeed(f))))];
                    return (
                      <tr key={cls}>
                        <th scope="row">{cls}</th>
                        <td className="r num">{feeds.length}</td>
                        <td>
                          {sources.map((x) => (
                            <div key={x}>{x}</div>
                          ))}
                        </td>
                        <td>
                          <Chips items={feeds.map((f) => f.symbol)} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="sup-foot">
              Stock, forex and commodity prices follow market hours. Being an underlying is separate from being
              collateral: a note on SOL or EUR/USD is backed by one of the collateral tokens above and settles in cash.
            </p>
          </div>
        </section>

        <section id="sources">
          <div className="wrap">
            <div className="section-head">
              <span className="eyebrow">Data sources</span>
              <h2>Where each price comes from.</h2>
              <p>
                Every fixing of a note (start price, coupon checks, barrier, final price) and every collateral valuation
                is read from a source below and written to the note's chain by the keeper. The issue wizard shows the
                same source next to each asset you pick.
              </p>
            </div>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Price from</th>
                    <th scope="col">Read on</th>
                    <th scope="col">What the price is of</th>
                    <th scope="col">Second source</th>
                    <th scope="col" className="r">
                      Underlyings
                    </th>
                    <th scope="col">Classes</th>
                    <th scope="col">Collateral it values</th>
                  </tr>
                </thead>
                <tbody>
                  {SOURCE_GROUPS.map((g) => {
                    const price = g.sources.find((x) => x.role === 'price')!;
                    const checks = g.sources.filter((x) => x.role === 'check');
                    return (
                      <tr key={g.key}>
                        <th scope="row">{price.provider}</th>
                        <td>{price.chain}</td>
                        <td>{price.detail[0].toUpperCase() + price.detail.slice(1)}</td>
                        <td>
                          {checks.length ? (
                            checks.map((c) => <div key={c.provider}>{c.provider}</div>)
                          ) : (
                            <span className="muted">None</span>
                          )}
                        </td>
                        <td className="r num">{g.symbols.length}</td>
                        <td>{g.classes.join(', ') || <span className="muted">None</span>}</td>
                        <td>
                          <Chips items={g.collateral} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <ul className="sup-notes">
              <li>
                <b>{PROVIDERS.length} providers.</b> Chainlink data feeds price crypto, forex, commodities and
                Robinhood's and Coinbase's stock tokens. Atlas prices Binance's bStocks, which have no Chainlink feed.
                CoinMarketCap never sets a price; it only has to agree with Atlas.
              </li>
              <li>
                <b>Prices are read on mainnet.</b> The notes run on testnets, but every price is the real one: the
                keeper reads the feed on the chain named above and writes it to the note.
              </li>
              <li>
                <b>The second source.</b> An Atlas price is written only if CoinMarketCap's latest price is within{' '}
                {pct(SECOND_SOURCE_TOLERANCE_BPS)} of it, or {pct(SECOND_SOURCE_TOLERANCE_CLOSED_BPS)} while the US
                stock market is closed. Otherwise the check waits. An Atlas price older than 15 minutes is refused.
              </li>
              <li>
                <b>Stock tokens are priced as tokens.</b> Chainlink's price of a Robinhood or Coinbase stock token is
                the share price times the token's multiplier, so a split or a reinvested dividend does not move a note's
                barrier. Atlas's price of a bStock is the token's own market price.
              </li>
              <li>
                <b>Dollar tokens have no oracle.</b> USDG, USDC and the test USDT on BNB Chain count at $1 as collateral.
              </li>
            </ul>
          </div>
        </section>

        <section id="notes" className="sup-alt">
          <div className="wrap">
            <div className="section-head">
              <span className="eyebrow">Note types</span>
              <h2>Five payoffs, on any chain and any underlying.</h2>
              <p>
                Issuers can also edit a payoff step by step: a stepped autocall level, a servicing fee, a different
                default rule.
              </p>
            </div>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Note</th>
                    <th scope="col">How it pays</th>
                  </tr>
                </thead>
                <tbody>
                  {(Object.keys(PRODUCT_LABELS) as ProductType[]).map((p) => (
                    <tr key={p}>
                      <th scope="row">{PRODUCT_LABELS[p]}</th>
                      <td>{PRODUCT_NOTES[p]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="sup-foot">
              Settlement at maturity is in cash, or in the underlying's token where the chain has one (the last column
              of the first table). There is no secondary market: units can be transferred to another verified address.
            </p>
          </div>
        </section>

        <section id="contracts">
          <div className="wrap">
            <div className="section-head">
              <span className="eyebrow">Contracts</span>
              <h2>Deployed and running.</h2>
              <p>
                The same engine on each chain. Chainlink CRE reads the prices and runs every observation and payment
                step. The contracts are not audited.
              </p>
            </div>
            <div className="sup-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Chain</th>
                    <th scope="col">Note engine</th>
                    <th scope="col">Cross-chain gateway</th>
                    <th scope="col">Explorer</th>
                  </tr>
                </thead>
                <tbody>
                  {NOTE_CHAINS.map((c) => (
                    <tr key={c}>
                      <th scope="row">
                        {NOTE_CHAIN_LABELS[c]}
                        <small>Chain ID {NOTE_CHAIN_IDS[c]}</small>
                      </th>
                      <td>
                        <Addr chain={c} address={DEPLOYED[c]?.engine} />
                      </td>
                      <td>
                        <Addr chain={c} address={XC[c]?.home.gateway} />
                      </td>
                      <td>
                        <a href={explorerOf(c)} target="_blank" rel="noopener">
                          {explorerOf(c).replace('https://', '')}
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="hero-cta sup-cta">
              <a href={APP_URL} className="btn btn-primary btn-lg">
                Browse live notes
              </a>
              <a href={ISSUE_URL} className="btn btn-ghost btn-lg">
                Issue a note
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="foot">
        <div className="wrap foot-inner">
          <Wordmark dark />
          <div className="foot-links">
            <a href="/">Home</a>
            <a href={APP_URL}>App</a>
            <a href={REPO_URL} target="_blank" rel="noopener">
              GitHub
            </a>
            <a href={STRATOS_URL} target="_blank" rel="noopener">
              stratoslab.xyz
            </a>
          </div>
          <small className="disclaimer">
            notes.markets is software running on test networks: notes here use test tokens with no value. Nothing on
            this page is an offer to sell, a solicitation to buy, or a recommendation of any security. The contracts are
            not audited. Robinhood, Coinbase, Base, Binance, BNB Chain, Paxos, Circle and Chainlink are trademarks of
            their owners; notes.markets is not affiliated with or endorsed by them.
          </small>
        </div>
      </footer>
    </div>
  );
}
