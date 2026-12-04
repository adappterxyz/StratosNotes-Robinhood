import { useState, type ReactNode } from 'react';
import { ExternalLink, Wallet } from 'lucide-react';
import { SOLANA_EXPLORER } from '@sn/core';
import { errText, short } from '../../lib/format';
import { useSolanaWallet } from './solanaWallet';

/** The Solana wallet: connect buttons for the wallets this browser has, or the connected address (`children` after it). */
export function SolanaWalletRow({ chain, children }: { chain?: string; children?: ReactNode }) {
  const sol = useSolanaWallet();
  const [err, setErr] = useState('');
  const connect = (name: string) =>
    sol.connect(name).then(
      () => setErr(''),
      (e) => setErr(errText(e)),
    );
  if (sol.address)
    return (
      <div className="row gap-8 flex-wrap small" data-solana-wallet={sol.address}>
        <Wallet className="i" />
        <a href={SOLANA_EXPLORER('address', sol.address, chain)} target="_blank" rel="noreferrer">
          {short(sol.address)} <ExternalLink className="i ic-11" />
        </a>
        {children}
        <button className="btn sm" onClick={() => sol.disconnect()}>
          Disconnect
        </button>
      </div>
    );
  if (!sol.wallets.length)
    return (
      <p className="notice warn xs" data-no-solana-wallet>
        No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload this page.
      </p>
    );
  return (
    <>
      <div className="row gap-8 flex-wrap">
        {sol.wallets.map((name) => (
          <button key={name} className="btn" onClick={() => connect(name)} data-solana-connect={name}>
            <Wallet className="i" /> Connect {name}
          </button>
        ))}
      </div>
      {err && <p className="xs err">{err}</p>}
    </>
  );
}
