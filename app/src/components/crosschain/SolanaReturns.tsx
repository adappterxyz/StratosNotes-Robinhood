import { useEffect, useState } from 'react';
import { CheckCircle2, Clock, ExternalLink, Undo2 } from 'lucide-react';
import { formatUnits, parseAbi } from 'viem';
import { bytes32ToSolana, solanaToBytes32, type ServedSolana, type SolanaInboxEntry } from '@sn/core';
import { useAddress, useChains, useSigner } from '../../lib/chains';
import { errText, short } from '../../lib/format';
import { settleOnSolana, solanaAddressLink, solanaInbox, solanaTxLink } from '../../lib/solana';
import { useSolanaWallet } from './solanaWallet';

/** HomeGatewayV3: where an account's releases go on a chain, and what waits for it to say. */
export const gatewayV3Abi = parseAbi([
  'function releaseAddress(address account, uint64 chainSelector) view returns (bytes32)',
  'function setReleaseAddress(uint64 chainSelector, bytes32 dest)',
  'function parked(address receipt, address account) view returns (uint256)',
  'function unpark(address receipt, address account)',
]);
const ZERO32 = `0x${'0'.repeat(64)}`;

/**
 * Where collateral locked on Solana comes back to. An EVM address cannot receive on Solana, so each account names a
 * Solana address at the gateway once; until it has, what a note releases to it waits at the gateway. A release sent
 * to Solana lands in the vault's inbox and is paid out from there (a bot does it within a minute or two; anyone can).
 */
export function SolanaReturns({ cfg, homeKey }: { cfg: ServedSolana; homeKey: string }) {
  const address = useAddress();
  const signer = useSigner();
  const { byKey } = useChains();
  const sol = useSolanaWallet();
  const home = byKey[homeKey];
  const [tick, setTick] = useState(0);
  const [dest, setDest] = useState<string | null | undefined>(undefined); // undefined: not read yet
  const [parked, setParked] = useState<Record<string, bigint>>({});
  const [inbox, setInbox] = useState<SolanaInboxEntry[]>([]);
  const [state, setState] = useState<{ busy: string; text: string; bad?: boolean; link?: string }>({
    busy: '',
    text: '',
  });
  const syms = Object.keys(cfg.tokens);

  useEffect(() => {
    if (!address || !home) return;
    let live = true;
    const read = async () => {
      const d = await home.client.readContract({
        address: cfg.gateway as `0x${string}`,
        abi: gatewayV3Abi,
        functionName: 'releaseAddress',
        args: [address as `0x${string}`, BigInt(cfg.selector)],
      });
      const p: Record<string, bigint> = {};
      for (const s of syms)
        p[s] = await home.client.readContract({
          address: cfg.gateway as `0x${string}`,
          abi: gatewayV3Abi,
          functionName: 'parked',
          args: [cfg.tokens[s].receipt as `0x${string}`, address as `0x${string}`],
        });
      const entries = await solanaInbox(cfg).catch(() => []);
      if (!live) return;
      setDest(d === ZERO32 ? null : bytes32ToSolana(d));
      setParked(p);
      setInbox(entries);
    };
    read().catch(() => {});
    const t = setInterval(() => read().catch(() => {}), 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [address, home, cfg, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!address || !home) return null;
  const symOfMint = (mint: string) => syms.find((s) => cfg.tokens[s].mint === mint);
  const mine = inbox.filter((e) => e.to === dest || e.to === sol.address);
  const waiting = syms.filter((s) => (parked[s] ?? 0n) > 0n);
  const act = async (busy: string, f: () => Promise<{ text: string; link?: string }>) => {
    setState({ busy, text: '' });
    try {
      setState({ busy: '', ...(await f()) });
      setTick((t) => t + 1);
    } catch (e) {
      setState({ busy: '', text: errText(e), bad: true });
    }
  };
  const register = () =>
    act('register', async () => {
      if (!sol.address) throw new Error('Connect the Solana wallet your collateral should return to.');
      const w = await signer(homeKey);
      const hash = await w.writeContract({
        address: cfg.gateway as `0x${string}`,
        abi: gatewayV3Abi,
        functionName: 'setReleaseAddress',
        args: [BigInt(cfg.selector), solanaToBytes32(sol.address)],
        account: w.account!,
        chain: w.chain,
      });
      await home.client.waitForTransactionReceipt({ hash });
      return { text: `Saved: collateral released to you on Solana goes to ${short(sol.address)}.` };
    });
  const unpark = (s: string) =>
    act(`unpark-${s}`, async () => {
      const w = await signer(homeKey);
      const hash = await w.writeContract({
        address: cfg.gateway as `0x${string}`,
        abi: gatewayV3Abi,
        functionName: 'unpark',
        args: [cfg.tokens[s].receipt as `0x${string}`, address as `0x${string}`],
        account: w.account!,
        chain: w.chain,
      });
      await home.client.waitForTransactionReceipt({ hash });
      return { text: `${s} is on its way to Solana: Chainlink CCIP delivers it in about 30 minutes.` };
    });
  const settle = (e: SolanaInboxEntry) =>
    act(`settle-${e.index}`, async () => {
      if (!sol.provider) throw new Error('Connect a Solana wallet to pay this out (any wallet can).');
      const sig = await settleOnSolana(cfg, sol.provider, e);
      return { text: 'Paid out on Solana.', link: solanaTxLink(cfg, sig) };
    });

  return (
    <div className="stack" data-solana-returns>
      <div className="row gap-8">
        <Undo2 className="i" />
        <strong>Where it comes back</strong>
      </div>
      {dest === undefined ? (
        <p className="xs muted">Reading your return address…</p>
      ) : dest ? (
        <p className="xs muted">
          When the note lets your collateral go, it is paid to{' '}
          <a href={solanaAddressLink(cfg, dest)} target="_blank" rel="noreferrer">
            {short(dest)} <ExternalLink className="i ic-11" />
          </a>{' '}
          on Solana.
          {sol.address && sol.address !== dest ? ' The connected Solana wallet is a different address.' : ''}
        </p>
      ) : (
        <p className="notice warn xs" data-no-return>
          No return address yet. Your wallet on {home.cfg.name} cannot receive on Solana, so name the Solana address
          your collateral should come back to. Until you do, what the note releases waits for you at the gateway.
        </p>
      )}
      {sol.address && sol.address !== dest && (
        <div>
          <button className="btn" onClick={register} disabled={!!state.busy} data-set-return>
            {dest ? `Change it to ${short(sol.address)}` : `Return it to ${short(sol.address)}`}
          </button>
        </div>
      )}
      {waiting.map((s) => (
        <div key={s} className="spread small" data-parked={s}>
          <span>
            <span className="num">{formatUnits(parked[s], cfg.tokens[s].decimals)}</span> {s} released by a note,
            waiting at the gateway{dest ? '' : ' for a return address'}
          </span>
          <button className="btn" onClick={() => unpark(s)} disabled={!!state.busy || !dest}>
            Send to Solana
          </button>
        </div>
      ))}
      {mine.length > 0 && (
        <ul className="xs m-0 pl-18" data-solana-inbox>
          {mine.map((e) => {
            const s = symOfMint(e.mint);
            return (
              <li key={e.id}>
                {e.settled ? <CheckCircle2 className="i ic-11" /> : <Clock className="i ic-11" />}{' '}
                <span className="num">{s ? formatUnits(e.amount, cfg.tokens[s].decimals) : e.amount.toString()}</span>{' '}
                {s ?? 'tokens'} to {short(e.to)}:{' '}
                {e.settled ? (
                  'paid out'
                ) : (
                  <>
                    arrived, paid out automatically within a couple of minutes{' '}
                    <button className="btn sm" onClick={() => settle(e)} disabled={!!state.busy || !sol.provider}>
                      Pay out now
                    </button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {state.text && (
        <div role="status" className={`xs ${state.bad ? 'err' : 'muted'}`}>
          {state.text}{' '}
          {state.link && (
            <a href={state.link} target="_blank" rel="noreferrer">
              See it on Solana <ExternalLink className="i ic-11" />
            </a>
          )}
        </div>
      )}
    </div>
  );
}
