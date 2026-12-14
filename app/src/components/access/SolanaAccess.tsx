/**
 * Investing in a note from Solana (docs/SOLANA.md part 2). On a note's page: the investor's panel (subscribe with
 * USDC on Solana, follow the subscription, claim what the note pays) and the issuer's (open the note to Solana, lend
 * the float, claim what Solana raised). In the portfolio: what a Solana wallet holds through the hub.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Clock, ExternalLink, Globe, XCircle } from 'lucide-react';
import { erc20Abi, formatUnits, parseAbi, parseUnits } from 'viem';
import {
  ACCESS_CANCEL_AFTER,
  accessClaimNet,
  accessHolder,
  accessOwed,
  accessReleasable,
  accessUnitsLeft,
  CHAIN_CASH,
  NOTE_HUB_ABI,
  solanaToBytes32,
  XC_CHAINS,
  type AccessInboxEntry,
  type AccessNote,
  type AccessPosition,
  type AccessSub,
  type NoteChain,
  type ServedSolanaAccess,
} from '@sn/core';
import { useAddress, useChains, useSigner } from '../../lib/chains';
import { errText, fmtMoney, short } from '../../lib/format';
import {
  accessBalances,
  accessHoldings,
  accessInbox,
  accessNote,
  accessTxLink,
  applyOnSolana,
  cancelFromSolana,
  claimFromSolana,
  subscribeFromSolana,
} from '../../lib/solanaAccess';
import { SolanaWalletRow } from '../crosschain/SolanaWalletRow';
import { useSolanaWallet } from '../crosschain/solanaWallet';

const hubAbi = parseAbi(NOTE_HUB_ABI);
const engineLedgerAbi = parseAbi([
  'function balanceOf(uint256 pid, address owner, uint256 asset) view returns (int256)',
  'function assetTokenOf(uint256 pid, uint256 asset) view returns (address)',
]);
const receiptAbi = parseAbi(['function remoteChainSelector() view returns (uint64)']);
/** The engine's assets per note: 0 the note, 1 its cash, then deliveries and collateral. */
const MAX_ASSETS = 8;
const quoteAbi = parseAbi(['function quoteHubSend(uint64 chainSelector, bytes data) view returns (uint256)']);
/** Any hub message, for a fee quote: they are all 224 bytes. */
const ANY_MESSAGE = `0x${'00'.repeat(31)}10${'00'.repeat(192)}` as const;
const CASH = 1;
const ZERO = /^0x0{40}$/i;

/** What investing from Solana needs for notes on `homeKey` (null: not offered there). */
export function useSolanaAccess(homeKey?: string): { cfg: ServedSolanaAccess; homeKey: string } | null {
  const { config } = useChains();
  return useMemo(() => {
    for (const c of config.chains) {
      if (homeKey && c.key !== homeKey) continue;
      const cfg = c.solanaAccess?.[0] ?? (c.solana ?? []).find((s) => s.access)?.access;
      if (cfg) return { cfg, homeKey: c.key };
    }
    return null;
  }, [config, homeKey]);
}

type Status = { busy: string; text: string; bad?: boolean; link?: string };
const idle: Status = { busy: '', text: '' };
function StatusLine({ state, linkText = 'See it on Solana' }: { state: Status; linkText?: string }) {
  if (!state.text) return null;
  return (
    <div role="status" className={`xs ${state.bad ? 'err' : 'muted'}`}>
      {state.text}{' '}
      {state.link && (
        <a href={state.link} target="_blank" rel="noreferrer">
          {linkText} <ExternalLink className="i ic-11" />
        </a>
      )}
    </div>
  );
}
const when = (sec: number) =>
  new Date(sec * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const cashText = (cfg: ServedSolanaAccess, base: bigint) =>
  `${fmtMoney(Number(formatUnits(base, cfg.cashDecimals)))} ${cfg.cashSymbol}`;
/** The note's own dollar on its chain: what the hub owes, lends and is lent in (not always Solana's USDC). */
const homeCash = (homeKey: string) => CHAIN_CASH[homeKey as NoteChain] ?? { token: 'USDC', decimals: 6 };
const homeText = (homeKey: string, base: bigint) =>
  `${fmtMoney(Number(formatUnits(base, homeCash(homeKey).decimals)))} ${homeCash(homeKey).token}`;

/** Reads that repeat every 30 seconds and after each action (`tick`). */
function usePolled<T>(read: () => Promise<T>, deps: unknown[]): T | undefined {
  const [v, setV] = useState<T>();
  useEffect(() => {
    let live = true;
    const run = () =>
      read()
        .then((x) => live && setV(x))
        .catch(() => {});
    run();
    const t = setInterval(run, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return v;
}

/** What the hub owes a Solana wallet on a note, in the home cash: collected already, plus its share of what the
 * note has paid the hub since. */
function useOwed(homeKey: string, cfg: ServedSolanaAccess, pid: bigint, wallet: string | null, tick: number) {
  const { byKey } = useChains();
  const home = byKey[homeKey];
  return usePolled(async () => {
    if (!home || !wallet) return undefined;
    const hub = cfg.hub as `0x${string}`;
    const holder = accessHolder(wallet);
    const [owed, note, key, ledger] = await Promise.all([
      home.client.readContract({
        address: hub,
        abi: hubAbi,
        functionName: 'owed',
        args: [pid, BigInt(cfg.selector), holder, BigInt(CASH)],
      }),
      home.client.readContract({ address: hub, abi: hubAbi, functionName: 'notes', args: [pid] }),
      home.client.readContract({
        address: hub,
        abi: hubAbi,
        functionName: 'holderKey',
        args: [pid, BigInt(cfg.selector), holder],
      }),
      home.client.readContract({
        address: home.cfg.engine as `0x${string}`,
        abi: engineLedgerAbi,
        functionName: 'balanceOf',
        args: [pid, hub, BigInt(CASH)],
      }),
    ]);
    const units = await home.client.readContract({ address: hub, abi: hubAbi, functionName: 'unitsOf', args: [key] });
    // The engine's ledger has 10 decimals; the home cash has its own (USDC and USDG: 6).
    return {
      owed: accessOwed({
        owed,
        ledger,
        decimals: homeCash(homeKey).decimals,
        units: BigInt(units),
        hubUnits: BigInt(note[8]),
      }),
      units: BigInt(units),
    };
  }, [home, cfg, pid, wallet, tick]);
}

/** A token the note owes a Solana wallet other than cash: collateral after a default, or a delivered token. */
type InKind = {
  asset: number;
  symbol: string;
  decimals: number;
  owed: bigint;
  /** A collateral receipt: the CCIP selector of the chain its token is locked on (null: a token of the home chain). */
  lockedOn: bigint | null;
};

/**
 * What the hub owes a Solana wallet in every asset but cash. Collateral locked on another chain never leaves it:
 * the claim releases the holder's share there, so each entry says where its token lives.
 */
function useInKind(homeKey: string, cfg: ServedSolanaAccess, pid: bigint, wallet: string | null, tick: number) {
  const { byKey } = useChains();
  const home = byKey[homeKey];
  return usePolled(async () => {
    if (!home || !wallet) return undefined;
    const hub = cfg.hub as `0x${string}`;
    const engine = home.cfg.engine as `0x${string}`;
    const holder = accessHolder(wallet);
    const read = home.client.readContract;
    const [note, key] = await Promise.all([
      read({ address: hub, abi: hubAbi, functionName: 'notes', args: [pid] }),
      read({ address: hub, abi: hubAbi, functionName: 'holderKey', args: [pid, BigInt(cfg.selector), holder] }),
    ]);
    const units = BigInt(await read({ address: hub, abi: hubAbi, functionName: 'unitsOf', args: [key] }));
    const out: InKind[] = [];
    for (let asset = 0; asset < MAX_ASSETS; asset++) {
      if (asset === note[2] || asset === note[3]) continue;
      const token = await read({
        address: engine,
        abi: engineLedgerAbi,
        functionName: 'assetTokenOf',
        args: [pid, BigInt(asset)],
      }).catch(() => null);
      if (!token || ZERO.test(token)) continue;
      const [owed, ledger, symbol, decimals, lockedOn, held] = await Promise.all([
        read({
          address: hub,
          abi: hubAbi,
          functionName: 'owed',
          args: [pid, BigInt(cfg.selector), holder, BigInt(asset)],
        }),
        read({ address: engine, abi: engineLedgerAbi, functionName: 'balanceOf', args: [pid, hub, BigInt(asset)] }),
        read({ address: token, abi: erc20Abi, functionName: 'symbol' }),
        read({ address: token, abi: erc20Abi, functionName: 'decimals' }),
        // Only a collateral receipt answers this; a hub from before in-kind claims has no heldInKind.
        read({ address: token, abi: receiptAbi, functionName: 'remoteChainSelector' }).catch(() => null),
        read({ address: hub, abi: hubAbi, functionName: 'heldInKind', args: [pid, BigInt(asset)] }).catch(() => 0n),
      ]);
      const total = accessOwed({
        owed,
        ledger,
        decimals,
        units,
        hubUnits: BigInt(note[8]),
        receipt: lockedOn !== null,
        held,
      });
      if (total > 0n) out.push({ asset, symbol, decimals, owed: total, lockedOn });
    }
    return out;
  }, [home, cfg, pid, wallet, tick]);
}

/** One token owed in kind, with the choice of where it is paid: made here, at the claim. */
function InKindClaim({
  cfg,
  item,
  homeName,
  busy,
  onClaim,
}: {
  cfg: ServedSolanaAccess;
  item: InKind;
  homeName: string;
  busy: boolean;
  onClaim: (item: InKind, to: string | undefined, where: string) => void;
}) {
  const { byKey } = useChains();
  const [addr, setAddr] = useState('');
  const onSolana = item.lockedOn !== null && item.lockedOn === BigInt(cfg.selector);
  const xc = item.lockedOn === null ? null : Object.values(XC_CHAINS).find((c) => BigInt(c.selector) === item.lockedOn);
  // Where an address is needed: the chain the token is locked on, or the note's own chain for a token that lives there.
  const there =
    item.lockedOn === null ? homeName : xc ? (byKey[xc.chain]?.cfg.name ?? xc.chain) : 'the chain it is locked on';
  const pays = item.lockedOn === null ? item.owed : accessReleasable(item.owed, item.decimals);
  const amount = `${formatUnits(pays, item.decimals)} ${item.symbol.replace(/\.[a-z]+$/, '')}`;
  return (
    <div className="stack" data-solana-in-kind={item.asset}>
      <div className="youpay">
        <div>
          <span className="label">Owed in kind</span>
          <span className="v">{amount}</span>
        </div>
        <div>
          <span className="label">Held on</span>
          <span className="v">{onSolana ? 'Solana' : there}</span>
        </div>
      </div>
      {pays === 0n ? (
        <p className="xs muted m-0">Too small to pay out yet.</p>
      ) : onSolana ? (
        <>
          <button
            className="btn primary"
            onClick={() => onClaim(item, undefined, 'this Solana wallet')}
            disabled={busy}
          >
            Receive {amount} in this Solana wallet
          </button>
          <p className="xs muted m-0">
            The token is locked on Solana and is released from the vault there to this wallet: no fee, about an hour.
          </p>
        </>
      ) : (
        <>
          <p className="xs muted m-0">
            {item.lockedOn === null
              ? `This token lives on ${there}. Name the address there that receives it:`
              : `This token is locked on ${there} and is released there. Name the address on ${there} that receives it:`}
          </p>
          <div className="row gap-8 flex-wrap">
            <input
              aria-label={`An address on ${there}`}
              placeholder="0x…"
              value={addr}
              onChange={(e) => setAddr(e.target.value.trim())}
            />
            <button
              className="btn"
              onClick={() => onClaim(item, addr, `${short(addr)} on ${there}`)}
              disabled={busy || !/^0x[0-9a-fA-F]{40}$/.test(addr)}
            >
              Send {amount} there
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The note page, investor side: shown once the issuer has opened the note to Solana. Subscribing pays USDC on Solana
 * once; the units are held for the wallet on the note's chain and show here when that chain has confirmed them.
 */
export function BuyFromSolana({ homeKey, pid, homeName }: { homeKey: string; pid: bigint; homeName: string }) {
  const found = useSolanaAccess(homeKey);
  const sol = useSolanaWallet();
  const [tick, setTick] = useState(0);
  const [unitsIn, setUnitsIn] = useState('10');
  const [homeAddr, setHomeAddr] = useState('');
  const [state, setState] = useState<Status>(idle);
  const cfg = found?.cfg;
  const note = usePolled<AccessNote | null>(
    () => (cfg ? accessNote(cfg, pid) : Promise.resolve(null)),
    [cfg, pid, tick],
  );
  const held = usePolled(
    () => (cfg && sol.address ? accessBalances(cfg, sol.address) : Promise.resolve(undefined)),
    [cfg, sol.address, tick],
  );
  const mine = usePolled(
    () => (cfg && sol.address ? accessHoldings(cfg, sol.address) : Promise.resolve(undefined)),
    [cfg, sol.address, tick],
  );
  const inbox = usePolled<AccessInboxEntry[]>(() => (cfg ? accessInbox(cfg) : Promise.resolve([])), [cfg, tick]);
  const position = mine?.positions.find((p) => p.pid === pid);
  const owed = useOwed(homeKey, cfg ?? ({} as ServedSolanaAccess), pid, cfg && position ? sol.address : null, tick);
  const inKind = useInKind(homeKey, cfg ?? ({} as ServedSolanaAccess), pid, cfg && position ? sol.address : null, tick);

  if (!cfg || !note || note.cap === 0n) return null;
  const now = Math.floor(Date.now() / 1000);
  const left = accessUnitsLeft(note, now);
  const units = /^\d+$/.test(unitsIn) ? BigInt(unitsIn) : 0n;
  const cost = units * note.price;
  const subs = (mine?.subs ?? []).filter((s) => s.pid === pid);
  const answerOf = (s: AccessSub) => inbox?.find((e) => e.kind === 'confirmed' && e.id === s.id && !e.done);
  const routeFee = BigInt(cfg.routeFee);
  // No route from this note's chain to Solana: claims are paid on the note's chain only.
  const hasRoute = /^0x[0-9a-fA-F]{40}$/.test(cfg.route) && !ZERO.test(cfg.route);
  const net = owed && hasRoute ? accessClaimNet(owed.owed, routeFee) : null;

  const act = async (busy: string, f: () => Promise<{ text: string; link?: string }>) => {
    setState({ busy, text: '' });
    try {
      setState({ busy: '', ...(await f()) });
      setTick((t) => t + 1);
    } catch (e) {
      setState({ busy: '', text: errText(e), bad: true });
    }
  };
  const subscribe = () =>
    act('subscribe', async () => {
      if (!sol.provider) throw new Error('Connect a Solana wallet first.');
      const sig = await subscribeFromSolana(cfg, sol.provider, pid, units);
      return {
        text: `Paid ${cashText(cfg, cost)} on Solana for ${units} units. ${homeName} confirms them in about an hour; they then show here. If the book is full or closed by then, the money comes back to this wallet.`,
        link: accessTxLink(cfg, sig),
      };
    });
  const receive = (e: AccessInboxEntry) =>
    act(`apply-${e.index}`, async () => {
      if (!sol.provider) throw new Error('Connect a Solana wallet first (any wallet can do this).');
      const sig = await applyOnSolana(cfg, sol.provider, e);
      return { text: e.amount > 0n ? 'Units received.' : 'Refund received.', link: accessTxLink(cfg, sig) };
    });
  const claim = (home?: string) =>
    act(home ? 'claim-home' : 'claim', async () => {
      if (!sol.provider) throw new Error('Connect a Solana wallet first.');
      const sig = await claimFromSolana(cfg, sol.provider, pid, CASH, home);
      return {
        text: home
          ? `Claim sent. ${homeName} pays ${short(home)} in full when the message arrives: about 30 minutes.`
          : `Claim sent. The payment arrives in this wallet on Solana in about an hour, less the ${cashText(cfg, routeFee)} transfer fee.`,
        link: accessTxLink(cfg, sig),
      };
    });
  const cancel = (s: AccessSub) =>
    act(`cancel-${s.id}`, async () => {
      if (!sol.provider) throw new Error('Connect a Solana wallet first.');
      const sig = await cancelFromSolana(cfg, sol.provider, s);
      return {
        text: `Asked ${homeName} to cancel. Its answer arrives in about an hour: the money comes back to this wallet, unless the units were issued in the meantime, and they then show here instead.`,
        link: accessTxLink(cfg, sig),
      };
    });
  const claimInKind = (item: InKind, to: string | undefined, where: string) =>
    act(`claim-${item.asset}`, async () => {
      if (!sol.provider) throw new Error('Connect a Solana wallet first.');
      const sig = await claimFromSolana(cfg, sol.provider, pid, item.asset, to);
      return {
        text: `Claim sent. ${item.symbol.replace(/\.[a-z]+$/, '')} is paid to ${where} once ${homeName} has the message: about an hour.`,
        link: accessTxLink(cfg, sig),
      };
    });

  return (
    <section className="card buy stack" data-buy-from-solana>
      <div className="spread">
        <h2>
          <Globe className="i" /> Buy from Solana
        </h2>
        <span className="xs muted">{left > 0n ? `Open until ${when(note.closesAt)}` : 'Closed on Solana'}</span>
      </div>
      <p className="xs muted m-0">
        Pay {cfg.cashSymbol} on Solana{cfg.chain.endsWith('devnet') ? ' devnet' : ''}, once. Your units are held for
        your Solana wallet on {homeName}, and you claim what the note pays from here. Each step crosses chains over
        Chainlink CCIP and takes about 30 minutes each way.
      </p>
      <SolanaWalletRow chain={cfg.chain}>
        <span className="muted">
          {held
            ? `holds ${cashText(cfg, held.cash)} and ${(Number(held.lamports) / 1e9).toFixed(3)} SOL`
            : 'reading balances…'}
        </span>
      </SolanaWalletRow>
      {left > 0n && (
        <>
          <div className="field">
            <label htmlFor="sol-units">
              How many units?{' '}
              <span className="muted">
                (1 unit = {cashText(cfg, note.price)} · {left.toString()} left on Solana)
              </span>
            </label>
            <input id="sol-units" inputMode="numeric" value={unitsIn} onChange={(e) => setUnitsIn(e.target.value)} />
          </div>
          {units > left && <p className="xs err">Only {left.toString()} units are left on Solana.</p>}
          {held && cost > held.cash && <p className="xs err">This wallet holds less than {cashText(cfg, cost)}.</p>}
          <button
            className="btn primary lg"
            disabled={!sol.provider || !!state.busy || units === 0n || units > left || (!!held && cost > held.cash)}
            onClick={subscribe}
            data-solana-subscribe
          >
            {state.busy === 'subscribe'
              ? 'Confirm in your Solana wallet…'
              : sol.provider
                ? `Subscribe for ${cashText(cfg, cost)}`
                : 'Connect a Solana wallet to subscribe'}
          </button>
          <p className="xs muted m-0">Whole units only. The CCIP fee is paid in SOL: keep about 0.15 SOL.</p>
        </>
      )}
      {subs.length > 0 && (
        <ul className="xs m-0 pl-18" data-solana-subs>
          {subs.map((s) => {
            const answer = answerOf(s);
            return (
              <li key={s.id}>
                {s.status === 'confirmed' ? (
                  <CheckCircle2 className="i ic-11" />
                ) : s.status === 'refunded' ? (
                  <XCircle className="i ic-11" />
                ) : (
                  <Clock className="i ic-11" />
                )}{' '}
                {s.units.toString()} units for {cashText(cfg, s.cash)}:{' '}
                {s.status === 'confirmed' ? (
                  'confirmed'
                ) : s.status === 'refunded' ? (
                  `not issued (the book was full or closed on ${homeName}); the money was returned`
                ) : answer ? (
                  <>
                    {answer.amount > 0n ? 'confirmed' : 'not issued'}, arriving within a couple of minutes{' '}
                    <button className="btn sm" onClick={() => receive(answer)} disabled={!!state.busy || !sol.provider}>
                      {answer.amount > 0n ? 'Receive units now' : 'Receive refund now'}
                    </button>
                  </>
                ) : s.askedAt > 0 && now >= s.askedAt + ACCESS_CANCEL_AFTER ? (
                  <>
                    {homeName} has not answered in time.{' '}
                    <button
                      className="btn sm"
                      onClick={() => cancel(s)}
                      disabled={!!state.busy || !sol.provider}
                      data-solana-cancel={s.id}
                    >
                      Ask for the {cashText(cfg, s.cash)} back
                    </button>
                  </>
                ) : (
                  `waiting for ${homeName} to confirm (about an hour from payment)`
                )}
              </li>
            );
          })}
        </ul>
      )}
      {position && (
        <div className="stack" data-solana-position>
          <div className="youpay">
            <div>
              <span className="label">You hold</span>
              <span className="v">{position.units.toString()} units</span>
            </div>
            <div>
              <span className="label">Claimable</span>
              <span className="v">{owed ? homeText(homeKey, owed.owed) : '…'}</span>
            </div>
          </div>
          {owed && owed.owed > 0n && (
            <>
              {hasRoute ? (
                <>
                  <button
                    className="btn primary"
                    onClick={() => claim()}
                    disabled={!!state.busy || net === null}
                    data-solana-claim
                  >
                    {net === null
                      ? `Too small to send to Solana (the transfer fee is ${cashText(cfg, routeFee)})`
                      : `Claim ${cashText(cfg, net)} on Solana`}
                  </button>
                  <p className="xs muted m-0">
                    Paid in {cfg.cashSymbol} to this Solana wallet, less a flat {cashText(cfg, routeFee)} transfer fee.
                    Payments add up: you can wait and claim several at once. Or claim the full amount to an address on{' '}
                    {homeName}, with no fee:
                  </p>
                </>
              ) : (
                <p className="xs muted m-0">
                  Payments of this note are made on {homeName}, in its own dollar: there is no transfer to Solana from
                  there yet. Name an address on {homeName} to be paid at:
                </p>
              )}
              <div className="row gap-8 flex-wrap">
                <input
                  aria-label={`An address on ${homeName}`}
                  placeholder="0x…"
                  value={homeAddr}
                  onChange={(e) => setHomeAddr(e.target.value.trim())}
                />
                <button
                  className="btn"
                  onClick={() => claim(homeAddr)}
                  disabled={!!state.busy || !/^0x[0-9a-fA-F]{40}$/.test(homeAddr)}
                >
                  Claim {homeText(homeKey, owed.owed)} there
                </button>
              </div>
            </>
          )}
          {(inKind ?? []).map((item) => (
            <InKindClaim
              key={item.asset}
              cfg={cfg}
              item={item}
              homeName={homeName}
              busy={!!state.busy}
              onClaim={claimInKind}
            />
          ))}
        </div>
      )}
      <StatusLine state={state} />
    </section>
  );
}

/**
 * The note page, issuer side: open the note to Solana. The issuer becomes the note's sponsor at the hub, sets how
 * many units Solana may sell and until when, and lends the hub a float: the hub subscribes with it on the
 * investors' behalf, and the note pays it straight back to the issuer, so a small float serves a large raise.
 * What Solana investors paid waits on Solana for the issuer to claim.
 */
export function OpenToSolana({
  homeKey,
  pid,
  homeName,
  issuerRole,
  subscribeStep,
  cashToken,
  unsold,
  bookCloses,
}: {
  homeKey: string;
  pid: bigint;
  homeName: string;
  issuerRole: number;
  /** The note's subscription step (null: it takes no subscriptions now). */
  subscribeStep: number | null;
  cashToken: string;
  unsold: number;
  /** When the note's own book closes (unix seconds). */
  bookCloses: number;
}) {
  const found = useSolanaAccess(homeKey);
  const address = useAddress();
  const signer = useSigner();
  const sol = useSolanaWallet();
  const { byKey } = useChains();
  const home = byKey[homeKey];
  const cfg = found?.cfg;
  const [tick, setTick] = useState(0);
  const [cap, setCap] = useState(String(Math.max(0, Math.floor(unsold))));
  const [float, setFloat] = useState('');
  const [state, setState] = useState<Status>(idle);
  const hub = cfg?.hub as `0x${string}`;
  const view = usePolled(async () => {
    if (!cfg || !home) return undefined;
    const [n, s] = await Promise.all([
      home.client.readContract({ address: hub, abi: hubAbi, functionName: 'notes', args: [pid] }),
      home.client.readContract({
        address: hub,
        abi: hubAbi,
        functionName: 'spokes',
        args: [pid, BigInt(cfg.selector)],
      }),
    ]);
    return {
      sponsor: n[0],
      unitPrice: n[6],
      float: n[7],
      units: n[8],
      cap: s[0],
      sold: s[1],
      closesAt: Number(s[2]),
      proceeds: s[4],
    };
  }, [cfg, home, pid, tick]);
  const onSolana = usePolled<AccessNote | null>(
    () => (cfg ? accessNote(cfg, pid) : Promise.resolve(null)),
    [cfg, pid, tick],
  );
  const inbox = usePolled<AccessInboxEntry[]>(() => (cfg ? accessInbox(cfg) : Promise.resolve([])), [cfg, tick]);

  if (!cfg || !home || !address || !view) return null;
  const sponsored = !ZERO.test(view.sponsor);
  const isSponsor = view.sponsor.toLowerCase() === address;
  if (sponsored && !isSponsor) return null;
  if (!sponsored && subscribeStep === null) return null;
  const open = view.cap > 0n;
  const waitingOpen = inbox?.find((e) => e.kind === 'open' && e.pid === pid && !e.done);
  // The spoke's book closes ahead of the note's own by the time a message takes to arrive.
  const closesAt = Math.max(0, bookCloses - 45 * 60);
  const tooLate = closesAt <= Date.now() / 1000;
  const homeDecimals = homeCash(homeKey).decimals;
  const unitPrice = sponsored ? view.unitPrice : 10n ** BigInt(homeDecimals);
  // The same price in Solana's dollar, which may have other decimals than the note's.
  const solanaPrice =
    homeDecimals >= cfg.cashDecimals
      ? unitPrice / 10n ** BigInt(homeDecimals - cfg.cashDecimals)
      : unitPrice * 10n ** BigInt(cfg.cashDecimals - homeDecimals);

  const act = async (busy: string, f: () => Promise<string>) => {
    setState({ busy, text: '' });
    try {
      setState({ busy: '', text: await f() });
      setTick((t) => t + 1);
    } catch (e) {
      setState({ busy: '', text: errText(e), bad: true });
    }
  };
  const write = async (req: {
    functionName: string;
    args: readonly unknown[];
    value?: bigint;
    address?: `0x${string}`;
    abi?: unknown;
  }) => {
    const w = await signer(homeKey);
    const hash = await w.writeContract({
      address: req.address ?? hub,
      abi: (req.abi ?? hubAbi) as never,
      functionName: req.functionName as never,
      args: req.args as never,
      value: req.value,
      account: w.account!,
      chain: w.chain,
    } as never);
    await home.client.waitForTransactionReceipt({ hash });
    return hash;
  };
  const messageFee = async () =>
    ((await home.client.readContract({
      address: cfg.gateway as `0x${string}`,
      abi: quoteAbi,
      functionName: 'quoteHubSend',
      args: [BigInt(cfg.selector), ANY_MESSAGE],
    })) *
      12n) /
    10n;
  const sponsor = () =>
    act('sponsor', async () => {
      await write({ functionName: 'sponsor', args: [pid, BigInt(issuerRole), subscribeStep!, 0, CASH, unitPrice] });
      return 'You are this note’s sponsor at the hub. Now open it to Solana.';
    });
  const openSpoke = () =>
    act('open', async () => {
      if (!/^\d+$/.test(cap) || BigInt(cap) === 0n) throw new Error('Enter how many units Solana may sell.');
      if (BigInt(cap) < view.sold)
        throw new Error(`Solana has sold ${view.sold} units already: the cap cannot be lower.`);
      await write({
        functionName: 'openSpoke',
        args: [pid, BigInt(cfg.selector), solanaPrice, BigInt(cap), BigInt(closesAt)],
        value: await messageFee(),
      });
      return `Sent. Solana shows the note in about 30 minutes: ${cap} units, open until ${when(closesAt)}.`;
    });
  const lend = () =>
    act('float', async () => {
      const amount = parseUnits(float || '0', homeDecimals);
      if (amount <= 0n) throw new Error('Enter an amount to lend.');
      const token = cashToken as `0x${string}`;
      const allowance = await home.client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [address as `0x${string}`, hub],
      });
      if (allowance < amount)
        await write({ address: token, abi: erc20Abi, functionName: 'approve', args: [hub, amount] });
      await write({ functionName: 'fundFloat', args: [pid, amount] });
      return `Lent ${homeText(homeKey, amount)} to the hub.`;
    });
  const takeBack = () =>
    act('unfloat', async () => {
      await write({ functionName: 'withdrawFloat', args: [pid, view.float] });
      return `Took ${homeText(homeKey, view.float)} of float back.`;
    });
  const claimProceeds = () =>
    act('proceeds', async () => {
      if (!sol.address) throw new Error('Connect the Solana wallet the money should be paid to.');
      await write({
        functionName: 'claimProceeds',
        args: [pid, BigInt(cfg.selector), solanaToBytes32(sol.address)],
        value: await messageFee(),
      });
      return `Sent. ${cashText(cfg, view.proceeds)} is paid to ${short(sol.address)} on Solana in about 30 minutes.`;
    });
  const applyOpen = () =>
    act('apply-open', async () => {
      if (!sol.provider || !waitingOpen) throw new Error('Connect a Solana wallet first (any wallet can do this).');
      await applyOnSolana(cfg, sol.provider, waitingOpen);
      return 'The note is now offered on Solana.';
    });

  return (
    <section className="card stack" data-open-to-solana>
      <h2>
        <Globe className="i" /> Open this note to Solana
      </h2>
      <p className="xs muted m-0">
        Investors on Solana pay {cfg.cashSymbol} there and never touch {homeName}. Their units are issued here to a hub
        that holds them for their Solana wallets. You fund payments here as usual; what Solana raised waits there for
        you to claim.
      </p>
      {!sponsored ? (
        <button className="btn primary" onClick={sponsor} disabled={!!state.busy || tooLate} data-sponsor>
          {tooLate ? 'Too close to the end of the book to open another chain' : 'Start: become the sponsor'}
        </button>
      ) : (
        <>
          <dl className="kv xs m-0">
            <div>
              <dt>On Solana</dt>
              <dd>
                {open ? `${view.sold} of ${view.cap} units sold, open until ${when(view.closesAt)}` : 'not open yet'}
                {open && !onSolana && (
                  <> (on its way: about 30 minutes{waitingOpen ? '; arrived, shown within a couple of minutes' : ''})</>
                )}
              </dd>
            </div>
            <div>
              <dt>Float at the hub</dt>
              <dd>{homeText(homeKey, view.float)}</dd>
            </div>
            <div>
              <dt>Raised on Solana, to claim</dt>
              <dd>{cashText(cfg, view.proceeds)}</dd>
            </div>
          </dl>
          {waitingOpen && (
            <div>
              <button className="btn sm" onClick={applyOpen} disabled={!!state.busy || !sol.provider}>
                Show it on Solana now
              </button>
            </div>
          )}
          {!tooLate && (
            <div className="row gap-8 flex-wrap">
              <label className="field" htmlFor="sol-cap">
                <span className="lbl">Units Solana may sell</span>
                <input id="sol-cap" inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value)} />
              </label>
              <button className="btn primary" onClick={openSpoke} disabled={!!state.busy} data-open-spoke>
                {open ? 'Change' : `Open until ${when(closesAt)}`}
              </button>
            </div>
          )}
          <div className="row gap-8 flex-wrap">
            <label className="field" htmlFor="sol-float">
              <span className="lbl">Lend the hub ({homeCash(homeKey).token})</span>
              <input id="sol-float" inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} />
            </label>
            <button className="btn" onClick={lend} disabled={!!state.busy} data-fund-float>
              Lend
            </button>
            {view.float > 0n && (
              <button className="btn" onClick={takeBack} disabled={!!state.busy}>
                Take it back
              </button>
            )}
          </div>
          <p className="xs muted m-0">
            The float is your own {homeCash(homeKey).token}, used to subscribe for Solana investors. Each subscription
            pays you at once inside the note, so the float needed is the largest burst of orders, not the raise; the
            issuer bot lends it again for you. A subscription with no float waits, and is refunded on Solana when its
            book closes there.
          </p>
          {view.proceeds > 0n && (
            <>
              <SolanaWalletRow chain={cfg.chain} />
              <button
                className="btn"
                onClick={claimProceeds}
                disabled={!!state.busy || !sol.address}
                data-claim-proceeds
              >
                Claim {cashText(cfg, view.proceeds)} on Solana
              </button>
            </>
          )}
        </>
      )}
      <StatusLine state={state} />
    </section>
  );
}

/** The portfolio: what the connected Solana wallet holds through the hub, per note, with a link to claim. */
/** Every home chain whose notes a Solana wallet can buy, with what that needs. */
function useSolanaAccessAll(): { cfg: ServedSolanaAccess; homeKey: string; name: string }[] {
  const { config } = useChains();
  return useMemo(
    () =>
      config.chains.flatMap((c) => {
        const cfg = c.solanaAccess?.[0] ?? (c.solana ?? []).find((s) => s.access)?.access;
        return cfg ? [{ cfg, homeKey: c.key, name: c.name }] : [];
      }),
    [config],
  );
}

export function SolanaHoldings({ noteLink }: { noteLink: (homeKey: string, pid: bigint) => string }) {
  const homes = useSolanaAccessAll();
  const sol = useSolanaWallet();
  const cfg = homes[0]?.cfg;
  // One program on Solana holds the positions of every home chain; each is read with its own home's addresses.
  const mine = usePolled(
    () =>
      sol.address
        ? Promise.all(homes.map(async (h) => ({ ...h, ...(await accessHoldings(h.cfg, sol.address!)) })))
        : Promise.resolve(undefined),
    [homes, sol.address],
  );
  if (!cfg) return null;
  const positions = (mine ?? []).flatMap((h) => h.positions.map((p) => ({ ...h, p })));
  const pending = (mine ?? []).flatMap((h) => h.subs.filter((s) => s.status === 'pending').map((s) => ({ ...h, s })));
  return (
    <div className="stack" data-solana-holdings>
      <p className="xs muted m-0">
        Notes bought with {cfg.cashSymbol} on Solana. The units are held for your Solana wallet on the note's own chain;
        open a note to claim what it has paid.
      </p>
      <SolanaWalletRow chain={cfg.chain} />
      {sol.address && mine && positions.length === 0 && pending.length === 0 && (
        <p className="xs muted m-0">This Solana wallet holds no notes yet.</p>
      )}
      {positions.map(({ p, homeKey, name }) => (
        <div key={`${homeKey}:${p.pid}`} className="spread small" data-solana-holding={`${homeKey}:${p.pid}`}>
          <span>
            <span className="num">{p.units.toString()}</span> units of note {p.pid.toString()} on {name}
          </span>
          <Link className="btn sm" to={noteLink(homeKey, p.pid)}>
            Open and claim
          </Link>
        </div>
      ))}
      {pending.map(({ s, homeKey, name, cfg: c }) => (
        <div key={s.id} className="spread small">
          <span>
            <Clock className="i ic-11" /> {s.units.toString()} units of note {s.pid.toString()} on {name} for{' '}
            {cashText(c, s.cash)}: waiting for confirmation
          </span>
          <Link className="btn sm" to={noteLink(homeKey, s.pid)}>
            Open
          </Link>
        </div>
      ))}
    </div>
  );
}
