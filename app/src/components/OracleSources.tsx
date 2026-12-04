/**
 * The oracle sources of the assets picked in the issue wizard: for each one, who sets its price, on which chain and
 * contract, and any second source that must agree. Underlyings and collateral both use it.
 */
import type { OracleSource } from '@sn/core';
import { AssetIcon } from './AssetIcon';

const short = (ref: string) =>
  ref
    .replace(/0x([0-9a-fA-F]{4})[0-9a-fA-F]{32}([0-9a-fA-F]{4})/, '0x$1…$2')
    .replace(/^([1-9A-HJ-NP-Za-km-z]{4})[1-9A-HJ-NP-Za-km-z]{24,36}([1-9A-HJ-NP-Za-km-z]{4})$/, '$1…$2');

function Source({ s }: { s: OracleSource }) {
  const ref = short(s.ref);
  return (
    <li className={`osrc-src osrc-${s.role}`} data-oracle-provider={s.provider}>
      <span className="pill plain">{s.role === 'price' ? 'price' : s.role}</span>
      <strong>{s.provider}</strong>
      {s.chain && <span>· {s.chain}</span>}
      {s.url ? (
        <a href={s.url} target="_blank" rel="noreferrer" className="mono" title={s.ref}>
          {ref}
        </a>
      ) : (
        <span className="mono" title={s.ref}>
          {ref}
        </span>
      )}
      <span className="dim">{s.detail}</span>
    </li>
  );
}

export function OracleSources({
  title,
  items,
}: {
  title: string;
  /** Each picked asset with its sources (empty: cash at face value). */
  items: Array<{ symbol: string; label?: string; sources: OracleSource[] }>;
}) {
  if (!items.length) return null;
  return (
    <div className="osrc" data-oracle-sources>
      <span className="lbl">{title}</span>
      <ul className="osrc-list">
        {items.map((it) => (
          <li key={it.symbol} className="osrc-asset" data-oracle-asset={it.symbol}>
            <span className="osrc-sym">
              <AssetIcon sym={it.symbol} size={16} />
              {it.label ?? it.symbol}
            </span>
            {it.sources.length ? (
              <ul className="osrc-srcs">
                {it.sources.map((s) => (
                  <Source key={s.provider + s.role} s={s} />
                ))}
              </ul>
            ) : (
              <span className="dim">cash, counted at face value: no oracle</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
