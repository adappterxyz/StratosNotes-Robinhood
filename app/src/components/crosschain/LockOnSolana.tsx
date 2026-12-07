import { useEffect, useState } from 'react';
import { ExternalLink, Lock } from 'lucide-react';
import { erc20Abi, formatUnits, parseUnits } from 'viem';
import { useAddress, useChains } from '../../lib/chains';
import { errText } from '../../lib/format';
import { lockOnSolana, requestTestTokens, solanaBalances, solanaTxLink } from '../../lib/solana';
import { CcipStatus } from './CcipStatus';
import { SolanaReturns } from './SolanaReturns';
import { SolanaWalletRow } from './SolanaWalletRow';
import { useSolana, useSolanaWallet } from './solanaWallet';

/**
 * Issue flow, collateral on Solana (docs/SOLANA.md): lock a stock token in the vault there with a Solana wallet;
 * Chainlink CCIP credits receipts (TSLAx.sol) to the issuing wallet on the note's chain, to pledge at Approve Terms.
 * `needed` names the receipts the terms pledge and how much of each.
 */
export function LockOnSolana({
  needed,
  homeKey,
  assetKey,
}: {
  needed: Array<{ receipt: string; amount: number }>;
  homeKey?: string;
  assetKey?: string;
}) {
  const found = useSolana(homeKey, assetKey);
  const address = useAddress();
  const { byKey } = useChains();
  const sol = useSolanaWallet();
  const [tick, setTick] = useState(0);
  const [amount, setAmount] = useState(String(needed[0]?.amount || ''));
  const [sym, setSym] = useState('');
  const [held, setHeld] = useState<{ lamports: bigint; tokens: Record<string, bigint> } | null>(null);
  const [receipts, setReceipts] = useState<Record<string, bigint>>({});
  const [state, setState] = useState<{ busy: boolean; text: string; bad?: boolean; msg?: string; tx?: string }>({
    busy: false,
    text: '',
  });
  const cfg = found?.cfg;
  const home = found ? byKey[found.homeKey] : undefined;
  /** The vault's tokens the terms pledge (by their receipt symbol), else every token it takes. */
  const all = cfg ? Object.keys(cfg.tokens) : [];
  const wanted = all.filter((s) => needed.some((n) => n.receipt === cfg!.tokens[s].receiptSymbol));
  const syms = wanted.length ? wanted : all;
  const pick = syms.includes(sym) ? sym : (syms[0] ?? '');

  useEffect(() => {
    if (!cfg || !sol.address) return setHeld(null);
    let live = true;
    const read = () =>
      solanaBalances(cfg, sol.address!)
        .then((b) => live && setHeld(b))
        .catch(() => {});
    read();
    const t = setInterval(read, 20_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [cfg, sol.address, tick]);

  useEffect(() => {
    if (!cfg || !home || !address) return;
    let live = true;
    const read = async () => {
      const out: Record<string, bigint> = {};
      for (const s of Object.keys(cfg.tokens))
        out[s] = await home.client.readContract({
          address: cfg.tokens[s].receipt as `0x${string}`,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [address as `0x${string}`],
        });
      if (live) setReceipts(out);
    };
    read().catch(() => {});
    const t = setInterval(() => read().catch(() => {}), 20_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [cfg, home, address, tick]);

  if (!cfg || !found || !home) return null;
  const t = cfg.tokens[pick];
  const getTest = async () => {
    if (!t || !sol.provider) return;
    setState({ busy: true, text: `Confirm in your Solana wallet: ask the faucet for test ${pick}…` });
    try {
      const tx = await requestTestTokens(cfg, sol.provider, pick);
      setState({
        busy: false,
        text: `Asked. Test ${pick} arrives in this Solana wallet within about a minute (once a day per wallet).`,
        tx,
      });
      // The faucet's bot answers on its next pass: read the balance again as it lands.
      for (const ms of [20_000, 45_000, 90_000]) setTimeout(() => setTick((x) => x + 1), ms);
    } catch (e) {
      setState({ busy: false, text: errText(e), bad: true });
    }
  };
  const lock = async () => {
    if (!t || !sol.provider || !address) return;
    setState({ busy: true, text: `Confirm in your Solana wallet: lock ${amount} ${pick}…` });
    try {
      const r = await lockOnSolana(cfg, sol.provider, pick, parseUnits(amount || '0', t.decimals), address);
      setState({
        busy: false,
        text: `Locked on Solana. Chainlink CCIP is delivering it to ${home.cfg.name}: about 30 minutes, then it shows here, ready to pledge.`,
        msg: r.messageId,
        tx: r.signature,
      });
      setTick((x) => x + 1);
    } catch (e) {
      setState({ busy: false, text: errText(e), bad: true });
    }
  };

  return (
    <div className="xc-panel stack" data-xc-lock={cfg.chain}>
      <div className="row gap-8">
        <Lock className="i" />
        <strong>Lock collateral on Solana</strong>
      </div>
      <p className="xs muted">
        This note's collateral stays on Solana: lock it in the vault there with your Solana wallet, and Chainlink CCIP
        credits receipts to your wallet on {home.cfg.name} to pledge at Approve Terms. The tokens never leave Solana.
        Delivery takes about 30 minutes, so lock well before the strike.
        {cfg.chain.endsWith('devnet')
          ? ` On Solana devnet, ${syms.join(', ')} ${syms.length > 1 ? 'are' : 'is'} a test copy made by notes.markets, not the real token.`
          : ''}
      </p>
      <SolanaWalletRow chain={cfg.chain}>
        <span className="muted">
          {held
            ? `holds ${syms.map((x) => `${formatUnits(held.tokens[x] ?? 0n, cfg.tokens[x].decimals)} ${x}`).join(', ')} and ${(Number(held.lamports) / 1e9).toFixed(3)} SOL`
            : 'reading balances…'}
        </span>
      </SolanaWalletRow>
      {cfg.faucet && t?.testCopy && sol.provider && (
        <div className="row gap-8 flex-wrap">
          <button className="btn" onClick={getTest} disabled={state.busy} data-solana-faucet>
            Get test {pick}
          </button>
          <span className="xs muted">
            Free test tokens for this wallet, once a day. Needs a little devnet SOL for the request.
          </span>
        </div>
      )}
      <div className="row gap-8 flex-wrap">
        {syms.length > 1 && (
          <label className="field" htmlFor="sol-token">
            <span className="lbl">Token</span>
            <select id="sol-token" value={pick} onChange={(e) => setSym(e.target.value)}>
              {syms.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field" htmlFor="sol-amount">
          <span className="lbl">Amount of {pick}</span>
          <input id="sol-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <button className="btn primary" onClick={lock} disabled={state.busy || !address || !sol.provider} data-lock>
          Lock on Solana
        </button>
      </div>
      {!address && <p className="xs muted">Connect the wallet that issues the note: the receipts go to it.</p>}
      <ul className="xs m-0 pl-18">
        {syms.map((s) => {
          const n = needed.find((x) => x.receipt === cfg.tokens[s].receiptSymbol);
          return (
            <li key={s}>
              {s} locked on Solana, ready to pledge:{' '}
              <strong>{formatUnits(receipts[s] ?? 0n, cfg.tokens[s].decimals)}</strong>
              {n?.amount ? ` (this issuance needs ${n.amount})` : ''}
            </li>
          );
        })}
      </ul>
      <CcipStatus state={state} />
      {state.tx && (
        <div className="xs muted">
          <a href={solanaTxLink(cfg, state.tx)} target="_blank" rel="noreferrer">
            The lock on Solana <ExternalLink className="i ic-11" />
          </a>
        </div>
      )}
      <SolanaReturns cfg={cfg} homeKey={found.homeKey} />
    </div>
  );
}
