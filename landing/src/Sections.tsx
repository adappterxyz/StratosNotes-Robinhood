/**
 * The page sections after the scroll story: why onchain, the three endings (inside the notes section), for issuers and
 * the FAQ. Built from the existing classes (.section-head, .cards3/.card, .steps, .side-tabs) plus a few of their own.
 */
import { useRef, useState } from 'react';

const APP_URL = '/app/';
const ISSUE_URL = '/app/issue';

export function WhyOnchain() {
  const rows: Array<[string, string, string]> = [
    [
      'Your exposure',
      "The issuer's balance sheet",
      'The issuer, backed by collateral pledged to the note at the ratio shown',
    ],
    ['Where prices come from', "The issuer's own calculation agent", 'Public Chainlink price feeds'],
    [
      "When you're paid",
      'Days later, through a custodian',
      'On the payment date once funded; claim any time, with a receipt',
    ],
    ['What you can check', 'A PDF term sheet', 'Every term, price and payment'],
    ['Who can take part', 'Private-bank clients, six-figure tickets', 'Testnet: any wallet with a verified email'],
  ];
  return (
    <section id="why" className="why-band snap">
      <div className="wrap">
        <div className="section-head" data-reveal>
          <span className="eyebrow">Why onchain</span>
          <h2>
            A private-bank product.
            <br />
            Public-chain transparency.
          </h2>
          <p>Same payoff, new plumbing. The market risk stays with you.</p>
        </div>
        <div className="why-table" data-reveal>
          <table>
            <thead>
              <tr>
                <th scope="col">
                  <span className="sr-only">Question</span>
                </th>
                <th scope="col">Bank-issued note</th>
                <th scope="col">notes.markets</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([k, a, b]) => (
                <tr key={k}>
                  <th scope="row">{k}</th>
                  <td data-h="Bank-issued note">{a}</td>
                  <td data-h="notes.markets">{b}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

/* ---- Outcomes: three tabs, each with a chart drawn to scale (100% start price and early repayment, 60% barrier). ---- */
const W = 600,
  H = 260;
const y = (pct: number) => 15 + ((125 - pct) * (H - 30)) / 85;
const OBS = [150, 270, 390, 510];
type Ending = {
  id: string;
  tab: string;
  tag: string;
  h: string;
  p: string;
  path: Array<[number, number]>;
  marks: Array<{ x: number; pct: number; kind: 'pay' | 'call' | 'ki' | 'end' }>;
  legend: Array<{ kind: 'pay' | 'call' | 'ki' | 'end'; t: string }>;
};
const ENDINGS: Ending[] = [
  {
    id: 'called',
    tab: 'Called early',
    tag: 'Ending 1 · Called early',
    h: 'Called early: principal plus the coupon.',
    p: "The underlying closes at or above its start price on a check date. You receive your principal and that period's coupon, and the note closes.",
    path: [
      [30, 100],
      [70, 97],
      [110, 93],
      [150, 95],
      [190, 99],
      [230, 103],
      [270, 108],
    ],
    marks: [
      { x: 150, pct: 95, kind: 'pay' },
      { x: 270, pct: 108, kind: 'call' },
    ],
    legend: [
      { kind: 'pay', t: 'Coupon paid' },
      { kind: 'call', t: 'Called · principal + coupon paid' },
    ],
  },
  {
    id: 'held',
    tab: 'Held to maturity',
    tag: 'Ending 2 · Held to maturity',
    h: 'Held to maturity: every coupon, then principal.',
    p: 'The underlying stays between the barrier and its start price. A coupon is due on every check date, and principal is due in full at maturity.',
    path: [
      [30, 100],
      [90, 93],
      [150, 88],
      [210, 80],
      [270, 84],
      [330, 77],
      [390, 90],
      [450, 85],
      [510, 93],
    ],
    marks: [
      { x: 150, pct: 88, kind: 'pay' },
      { x: 270, pct: 84, kind: 'pay' },
      { x: 390, pct: 90, kind: 'pay' },
      { x: 510, pct: 93, kind: 'end' },
    ],
    legend: [
      { kind: 'pay', t: 'Coupon paid' },
      { kind: 'end', t: 'Every coupon · full principal' },
    ],
  },
  {
    id: 'breached',
    tab: 'Barrier breached',
    tag: 'Ending 3 · Barrier breached',
    h: "The risk you're paid the coupon to take.",
    p: 'The underlying closes below the barrier and finishes below its start price. Coupons already paid are yours; principal is returned as the underlying, or its value, at the final price.',
    path: [
      [30, 100],
      [90, 94],
      [150, 88],
      [210, 75],
      [270, 55],
      [330, 64],
      [390, 72],
      [450, 68],
      [510, 76],
    ],
    marks: [
      { x: 150, pct: 88, kind: 'pay' },
      { x: 270, pct: 55, kind: 'ki' },
      { x: 390, pct: 72, kind: 'pay' },
      { x: 510, pct: 76, kind: 'end' },
    ],
    legend: [
      { kind: 'pay', t: 'Coupon paid' },
      { kind: 'ki', t: 'Barrier breached' },
      { kind: 'end', t: 'Ends below start price' },
    ],
  },
];

function Mark({ kind }: { kind: 'pay' | 'call' | 'ki' | 'end' }) {
  return (
    <svg className={`oc-mk ${kind}`} viewBox="0 0 12 12" aria-hidden="true">
      {kind === 'ki' ? (
        <path d="M6 1 11 10H1z" />
      ) : kind === 'end' || kind === 'call' ? (
        <rect x="1.5" y="1.5" width="9" height="9" />
      ) : (
        <circle cx="6" cy="6" r="4.5" />
      )}
    </svg>
  );
}

function OutcomeChart({ e }: { e: Ending }) {
  return (
    <div className="oc-chart">
      <div className="oc-plot">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${e.tag}: ${e.legend.map((l) => l.t).join(', ')}`}>
          {OBS.map((x) => (
            <line key={x} x1={x} x2={x} y1={10} y2={H - 10} className="oc-obs" />
          ))}
          <line x1={20} x2={W - 10} y1={y(100)} y2={y(100)} className="oc-strike" />
          <line x1={20} x2={W - 10} y1={y(60)} y2={y(60)} className="oc-ki" />
          <polyline points={e.path.map(([x, p]) => `${x},${y(p)}`).join(' ')} className="oc-path" />
          {e.marks.map((m) =>
            m.kind === 'ki' ? (
              <path
                key={m.x}
                d={`M${m.x} ${y(m.pct) - 9} L${m.x + 9} ${y(m.pct) + 7} L${m.x - 9} ${y(m.pct) + 7}Z`}
                className={`oc-m ${m.kind}`}
              />
            ) : m.kind === 'pay' ? (
              <circle key={m.x} cx={m.x} cy={y(m.pct)} r={7} className={`oc-m ${m.kind}`} />
            ) : (
              <rect key={m.x} x={m.x - 7} y={y(m.pct) - 7} width={14} height={14} className={`oc-m ${m.kind}`} />
            ),
          )}
        </svg>
        <span className="oc-axis" style={{ top: `${(y(100) / H) * 100}%` }}>
          Early repayment 100%
        </span>
        <span className="oc-axis ki" style={{ top: `${(y(60) / H) * 100}%` }}>
          Barrier 60%
        </span>
      </div>
      <ul className="oc-legend">
        <li className="ax" aria-hidden="true">
          <i className="oc-sw" />
          Early repayment 100%
        </li>
        <li className="ax" aria-hidden="true">
          <i className="oc-sw ki" />
          Barrier 60%
        </li>
        {e.legend.map((l) => (
          <li key={l.t}>
            <Mark kind={l.kind} />
            {l.t}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Outcomes() {
  const [i, setI] = useState(0);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (n: number) => {
    const k = (n + ENDINGS.length) % ENDINGS.length;
    setI(k);
    refs.current[k]?.focus();
  };
  const e = ENDINGS[i];
  return (
    <div id="outcomes" className="oc-block snap">
      <div className="wrap">
        <div className="section-head oc-head" data-reveal>
          <h3>Three endings. All written on day one.</h3>
          <p>Illustrations, not forecasts.</p>
        </div>
        <div className="oc" data-reveal>
          <div className="side-tabs oc-tabs" role="tablist" aria-label="How a note can end">
            {ENDINGS.map((t, k) => (
              <button
                key={t.id}
                ref={(el) => {
                  refs.current[k] = el;
                }}
                id={`oc-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={i === k}
                aria-controls="oc-panel"
                tabIndex={i === k ? 0 : -1}
                className={i === k ? 'on' : ''}
                onClick={() => setI(k)}
                onKeyDown={(ev) => {
                  if (ev.key === 'ArrowRight') {
                    ev.preventDefault();
                    move(k + 1);
                  } else if (ev.key === 'ArrowLeft') {
                    ev.preventDefault();
                    move(k - 1);
                  } else if (ev.key === 'Home') {
                    ev.preventDefault();
                    move(0);
                  } else if (ev.key === 'End') {
                    ev.preventDefault();
                    move(ENDINGS.length - 1);
                  }
                }}
              >
                {t.tab}
              </button>
            ))}
          </div>
          <div id="oc-panel" className="oc-panel" role="tabpanel" aria-labelledby={`oc-tab-${e.id}`} key={e.id}>
            <div className="oc-text">
              <span className={`tag${e.id === 'breached' ? ' risk' : ' ok'}`}>{e.tag}</span>
              <h3>{e.h}</h3>
              <p>{e.p}</p>
            </div>
            <OutcomeChart e={e} />
          </div>
          <p className="oc-foot">Which ending applies is decided by Chainlink-reported prices. Not by the issuer.</p>
        </div>
      </div>
    </div>
  );
}

export function ForIssuers() {
  const cards = [
    ['Launch in minutes', 'Pick a template. The term sheet writes itself.'],
    ['Fund against collateral', 'Lock tokens, raise stablecoins, keep your view.'],
    ['Automated operations', 'Chainlink runs every price check and payment.'],
    ['Onchain distribution', 'Verified wallets subscribe on three chains, or from Solana in USDC.'],
  ];
  // For a holder of stock tokens: issuing a note against borrowing on them or trading options. Each cell is a
  // verdict word and a short reason; the note's column is the highlighted one.
  type Cell = [tone: 'y' | 'no' | 'mid', word: string, why?: string];
  const rows: Array<[string, Cell, Cell, Cell]> = [
    [
      'Cash now, without selling',
      ['y', 'Yes', 'the full amount subscribed'],
      ['no', 'No', 'a small premium only'],
      ['y', 'Yes', 'the amount borrowed'],
    ],
    [
      'Repay less if the stock collapses',
      ['y', 'Yes', 'below the barrier'],
      ['mid', 'At a price', 'only by buying puts'],
      ['no', 'No', 'the full loan is owed'],
    ],
    [
      'No overnight liquidation',
      ['y', 'Yes', 'checked on set dates, with time to top up'],
      ['y', 'Yes'],
      ['no', 'No', 'liquidated on any sharp drop'],
    ],
    [
      'Works on stock tokens today',
      ['y', 'Yes', 'on testnet, on four chains'],
      ['no', 'Barely', 'almost no on-chain market'],
      ['mid', 'Partly', 'a few tokens, a few venues'],
    ],
  ];
  const heads = ['Issue a note', 'Options', 'Backed loan'];
  return (
    <>
      <section id="issuers" className="snap">
        <div className="wrap">
          <div className="section-head" data-reveal>
            <span className="eyebrow">For issuers</span>
            <h2>Raise against what you already hold.</h2>
            <div className="hero-cta">
              <a href={ISSUE_URL} className="btn btn-primary btn-lg">
                Issue a note
              </a>
            </div>
          </div>
          <div className="cards4">
            {cards.map(([t, p]) => (
              <div key={t} className="card" data-reveal>
                <h3>{t}</h3>
                <p>{p}</p>
              </div>
            ))}
          </div>
          <p className="fine" data-reveal>
            You remain responsible for where and to whom you offer a note.
          </p>
        </div>
      </section>
      <section id="why-a-note" className="snap">
        <div className="wrap">
          <div className="section-head" data-reveal>
            <span className="eyebrow">Why a note</span>
            <h2>A loan with a floor.</h2>
            <p>
              For a holder of stock tokens, a note is the only one of the three that gives cash, downside protection and
              the upside together.
            </p>
          </div>
          <div
            className="cmp"
            role="table"
            aria-label="Issuing a note compared with options and a backed loan"
            data-reveal
          >
            <div className="cmp-row cmp-head" role="row">
              <span role="columnheader">For a holder of stock tokens</span>
              {heads.map((h, i) => (
                <span key={h} role="columnheader" className={i === 0 ? 'note' : undefined}>
                  {h}
                </span>
              ))}
            </div>
            {rows.map(([q, ...cells]) => (
              <div key={q} className="cmp-row" role="row">
                <span className="cmp-q" role="rowheader">
                  {q}
                </span>
                {cells.map(([tone, word, why], i) => (
                  <span key={heads[i]} role="cell" className={i === 0 ? 'note' : undefined} data-label={heads[i]}>
                    <b className={tone}>{word}</b>
                    {why}
                  </span>
                ))}
              </div>
            ))}
          </div>
          <p className="fine" data-reveal>
            The cost: a coupon, more collateral than is raised, and investors must subscribe. Availability of options
            and loans on stock tokens is our reading of the market, November 2026. Testnet only.
          </p>
        </div>
      </section>
    </>
  );
}

export function Faq() {
  const qa: Array<[string, string]> = [
    [
      'What happens if the issuer disappears?',
      "Each note shows its collateral ratio. If the issuer misses a payment, Chainlink declares a default and holders are paid from the pledged collateral, up to its value. If that is less than what's owed, holders take the shortfall.",
    ],
    [
      'Where do the prices come from?',
      "Chainlink price feeds. For Binance's stock tokens, Atlas sets the price and it is used only when CoinMarketCap agrees. The same source sets the start price and decides every coupon and repayment.",
    ],
    [
      'Can I lose money?',
      'Yes, some or all of it. If the price ends below the barrier, your principal falls with it. If the issuer defaults, you are limited to the pledged collateral. Coupons already paid are yours.',
    ],
    [
      'What if the collateral is on another chain?',
      'It stays there, locked in a vault. Chainlink CCIP tells the note about the lock and sends the release back at the end; each message takes about 20 minutes. Token issuers can still pause or freeze their tokens, and the contracts are not audited.',
    ],
    [
      'Can I exit before maturity?',
      "There's no secondary market and no buyback. You can transfer your notes to another verified address, and a note ends early if it is repaid early.",
    ],
    [
      'Who can invest?',
      'On testnet, anyone with a verified email, using test tokens with no value. A live offering will apply eligibility and jurisdiction rules.',
    ],
  ];
  return (
    <section id="faq" className="snap">
      <div className="wrap">
        <div className="section-head" data-reveal>
          <span className="eyebrow">FAQ</span>
          <h2>Straight answers</h2>
        </div>
        <div className="faq" data-reveal>
          {qa.map(([q, a], i) => (
            <FaqItem key={q} q={q} a={a} id={`faq-${i}`} first={i === 0} />
          ))}
        </div>
      </div>
    </section>
  );
}

export { APP_URL, ISSUE_URL };

/** One FAQ answer that opens and closes with a height animation (grid rows 0fr to 1fr), the first one open. */
function FaqItem({ q, a, id, first }: { q: string; a: string; id: string; first: boolean }) {
  const [open, setOpen] = useState(first);
  return (
    <div className={`faq-item${open ? ' open' : ''}`}>
      <h3 className="faq-q">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-a`}
          id={`${id}-q`}
          onClick={() => setOpen((o) => !o)}
        >
          <span>{q}</span>
          <span className="faq-icon" aria-hidden="true" />
        </button>
      </h3>
      <div className="faq-a" id={`${id}-a`} role="region" aria-labelledby={`${id}-q`} aria-hidden={!open}>
        <div className="faq-a-inner">
          <p>{a}</p>
        </div>
      </div>
    </div>
  );
}
