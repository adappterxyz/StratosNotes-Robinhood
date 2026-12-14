/**
 * Buying a note from another EVM chain (docs/HUB-AND-SPOKES.md). On a note's page: the investor's panel (pay the
 * stablecoin of the chain you are on at its desk, follow the units, claim what the note pays, paid there from
 * notes.markets' float) and the issuer's (open the note to the other chains, lend the float, claim what they raised).
 * The Solana panels are in SolanaAccess.tsx; the hub on the note's chain is the same contract for both.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, ExternalLink, Globe } from 'lucide-react';
import { erc20Abi, formatEther, formatUnits, pad, parseAbi, parseUnits } from 'viem';
import { accessOwed, accessReleasable, NOTE_HUB_ABI, solanaToBytes32, XC_CHAINS } from '@sn/core';
import { useAddress, useChains, useSigner, cashSymbol } from '../../lib/chains';
import { errText, fmtMoney, short } from '../../lib/format';
import { evmHome, type EvmHome, type EvmSpoke } from '../../lib/evmSpokes';

const hubAbi = parseAbi(NOTE_HUB_ABI);
const deskAbi = parseAbi([
  'function offers(uint256 pid) view returns (uint128 price, uint64 cap, uint64 closesAt, uint64 taken)',
  'function unitsOf(uint256 pid, address holder) view returns (uint64)',
  'function quoteSend() view returns (uint256)',
  'function subscribe(uint256 pid, uint64 units) payable returns (bytes32)',
  'function claim(uint256 pid, uint256 asset, bytes32 homeDest) payable returns (bytes32)',
  'function subsOf(address investor) view returns (bytes32[])',
  'function subs(bytes32 id) view returns (uint8 status, uint64 units, uint128 price, address investor, uint64 askedAt, uint256 pid)',
  'function cancelAfter() view returns (uint32)',
  'function cancel(bytes32 id) payable returns (bytes32)',
]);
/** SpokeDesk.PENDING: paid for, and the note's chain has not answered yet. */
const PENDING = 1;
const engineLedgerAbi = parseAbi([
  'function balanceOf(uint256 pid, address owner, uint256 asset) view returns (int256)',
  'function assetTokenOf(uint256 pid, uint256 asset) view returns (address)',
]);
const receiptAbi = parseAbi(['function remoteChainSelector() view returns (uint64)']);
/** The engine's assets per note: 0 the note, 1 its cash, then deliveries and collateral. */
const MAX_ASSETS = 8;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const quoteAbi = parseAbi(['function quoteHubSend(uint64 chainSelector, bytes data) view returns (uint256)']);
/** Any hub message, for a fee quote: they are all 224 bytes. */
const ANY_MESSAGE = `0x${'00'.repeat(31)}10${'00'.repeat(192)}` as const;
const CASH = 1n;
const NO_DEST = `0x${'00'.repeat(32)}` as const;
const ZERO = /^0x0{40}$/i;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

type Status = { busy: string; text: string; bad?: boolean; link?: string };
const idle: Status = { busy: '', text: '' };
function StatusLine({ state }: { state: Status }) {
  if (!state.text) return null;
  return (
    <div role="status" className={`xs ${state.bad ? 'err' : 'muted'}`}>
      {state.text}{' '}
      {state.link && (
        <a href={state.link} target="_blank" rel="noreferrer">
          Follow it on CCIP <ExternalLink className="i ic-11" />
        </a>
      )}
    </div>
  );
}
const when = (sec: number) =>
  new Date(sec * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const ccip = (hash: string) => `https://ccip.chain.link/tx/${hash}`;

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

type Offer = { spoke: EvmSpoke; price: bigint; cap: bigint; closesAt: number; taken: bigint; mine: bigint };

/** The note at each desk: what is offered there and what the connected wallet holds through it. */
function useOffers(home: EvmHome | undefined, pid: bigint, address: string | null, tick: number) {
  const { byKey } = useChains();
  return usePolled(async () => {
    const out: Offer[] = [];
    for (const spoke of home?.spokes ?? []) {
      const there = byKey[spoke.chain];
      if (!there) continue;
      const desk = { address: spoke.desk, abi: deskAbi } as const;
      const [o, mine] = await Promise.all([
        there.client.readContract({ ...desk, functionName: 'offers', args: [pid] }),
        address
          ? there.client.readContract({ ...desk, functionName: 'unitsOf', args: [pid, address as `0x${string}`] })
          : Promise.resolve(0n),
      ]);
      if (o[1] > 0n || BigInt(mine) > 0n)
        out.push({
          spoke,
          price: o[0],
          cap: BigInt(o[1]),
          closesAt: Number(o[2]),
          taken: BigInt(o[3]),
          mine: BigInt(mine),
        });
    }
    return out;
  }, [home, pid, address, tick, byKey]);
}

/** A token the note owes a holder other than cash: the stock of a physical delivery, or collateral after a default. */
type InKind = {
  asset: number;
  symbol: string;
  decimals: number;
  owed: bigint;
  /** A collateral receipt: the CCIP selector of the chain its token is locked on (null: a token of the home chain). */
  lockedOn: bigint | null;
};

/**
 * What the hub owes a wallet on a spoke in every asset but cash. A token never crosses to the investor's chain: one
 * of the home chain is paid there, and collateral locked on another chain is released where it is locked.
 */
function useInKind(home: EvmHome, spoke: EvmSpoke, pid: bigint, address: string | null, units: bigint, tick: number) {
  const { byKey } = useChains();
  const homeChain = byKey[home.chain];
  return usePolled(async () => {
    if (!homeChain || !address || units === 0n) return undefined;
    const engine = homeChain.cfg.engine as `0x${string}`;
    const holder = pad(address as `0x${string}`, { size: 32 });
    const read = homeChain.client.readContract;
    const note = await read({ address: home.hub, abi: hubAbi, functionName: 'notes', args: [pid] });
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
          address: home.hub,
          abi: hubAbi,
          functionName: 'owed',
          args: [pid, spoke.selector, holder, BigInt(asset)],
        }),
        read({
          address: engine,
          abi: engineLedgerAbi,
          functionName: 'balanceOf',
          args: [pid, home.hub, BigInt(asset)],
        }),
        read({ address: token, abi: erc20Abi, functionName: 'symbol' }),
        read({ address: token, abi: erc20Abi, functionName: 'decimals' }),
        // Only a collateral receipt answers this.
        read({ address: token, abi: receiptAbi, functionName: 'remoteChainSelector' }).catch(() => null),
        read({ address: home.hub, abi: hubAbi, functionName: 'heldInKind', args: [pid, BigInt(asset)] }).catch(
          () => 0n,
        ),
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
  }, [homeChain, home, spoke, pid, address, units, tick]);
}

/** One token owed in kind: where it is held, and the address there that receives it (this wallet's by default). */
function InKindClaim({
  item,
  spoke,
  homeName,
  wallet,
  busy,
  onClaim,
}: {
  item: InKind;
  spoke: EvmSpoke;
  homeName: string;
  wallet: string;
  busy: boolean;
  onClaim: (item: InKind, dest: `0x${string}`, where: string) => void;
}) {
  const { byKey } = useChains();
  const [addr, setAddr] = useState('');
  const xc = item.lockedOn === null ? null : Object.values(XC_CHAINS).find((c) => BigInt(c.selector) === item.lockedOn);
  // An EVM wallet has the same address on every EVM chain; collateral locked anywhere else (Solana) needs one named.
  const evm = item.lockedOn === null || !!xc;
  const here = item.lockedOn !== null && item.lockedOn === spoke.selector;
  const there = item.lockedOn === null ? homeName : xc ? (byKey[xc.chain]?.cfg.name ?? xc.chain) : 'Solana';
  const pays = item.lockedOn === null ? item.owed : accessReleasable(item.owed, item.decimals);
  const amount = `${formatUnits(pays, item.decimals)} ${item.symbol.replace(/\.[a-z]+$/, '')}`;
  const valid = evm ? ADDRESS.test(addr) : SOLANA_ADDRESS.test(addr);
  const send = (to: string) =>
    onClaim(item, evm ? pad(to as `0x${string}`, { size: 32 }) : solanaToBytes32(to), `${short(to)} on ${there}`);
  return (
    <div className="stack" data-evm-in-kind={item.asset}>
      <div className="youpay">
        <div>
          <span className="label">Owed in kind</span>
          <span className="v">{amount}</span>
        </div>
        <div>
          <span className="label">Held on</span>
          <span className="v">{there}</span>
        </div>
      </div>
      {pays === 0n ? (
        <p className="xs muted m-0">Too small to pay out yet.</p>
      ) : (
        <>
          {evm && (
            <button className="btn primary" onClick={() => send(wallet)} disabled={busy}>
              Receive {amount} at {short(wallet)} on {there}
            </button>
          )}
          <p className="xs muted m-0">
            {item.lockedOn === null
              ? `This token lives on ${there} and is paid there, with no fee.`
              : here
                ? `This token is locked on ${there} and is released there, with no fee.`
                : `This token is locked on ${there} and is released there, with no fee. It does not move to another chain.`}{' '}
            {evm ? `Or name another address on ${there}:` : `Name the Solana address that receives it:`}
          </p>
          <div className="row gap-8 flex-wrap">
            <input
              aria-label={`An address on ${there}`}
              placeholder={evm ? '0x…' : 'A Solana address'}
              value={addr}
              onChange={(e) => setAddr(e.target.value.trim())}
            />
            <button className="btn" onClick={() => send(addr)} disabled={busy || !valid}>
              Send {amount} there
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** One desk: buy there, and claim there what the note has paid. */
function DeskPanel({
  home,
  offer,
  pid,
  homeName,
  homeCash,
  onDone,
}: {
  home: EvmHome;
  offer: Offer;
  pid: bigint;
  homeName: string;
  homeCash: { symbol: string; decimals: number };
  onDone: () => void;
}) {
  const { byKey } = useChains();
  const address = useAddress();
  const signer = useSigner();
  const { spoke } = offer;
  const there = byKey[spoke.chain]!;
  const homeChain = byKey[home.chain];
  const [unitsIn, setUnitsIn] = useState('1');
  const [homeAddr, setHomeAddr] = useState('');
  const [state, setState] = useState<Status>(idle);
  const [tick, setTick] = useState(0);
  const symbol = cashSymbol(there.cfg, spoke.cash);
  const name = there.cfg.name;
  const money = (base: bigint, decimals = spoke.cashDecimals) =>
    `${fmtMoney(Number(formatUnits(base, decimals)))} ${symbol}`;
  const wallet = usePolled(async () => {
    if (!address) return undefined;
    const [cash, native, fee] = await Promise.all([
      there.client.readContract({
        address: spoke.cash,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [address as `0x${string}`],
      }),
      there.client.getBalance({ address: address as `0x${string}` }),
      there.client.readContract({ address: spoke.desk, abi: deskAbi, functionName: 'quoteSend' }),
    ]);
    return { cash, native, fee: (fee * 12n) / 10n };
  }, [there, spoke, address, tick]);
  // What the hub owes this wallet on the note, in the home cash: counted already, plus its share of what the note
  // has paid the hub since.
  const owed = usePolled(async () => {
    if (!homeChain || !address || offer.mine === 0n) return undefined;
    const holder = pad(address as `0x${string}`, { size: 32 });
    const read = homeChain.client.readContract;
    const [counted, note, ledger] = await Promise.all([
      read({ address: home.hub, abi: hubAbi, functionName: 'owed', args: [pid, spoke.selector, holder, CASH] }),
      read({ address: home.hub, abi: hubAbi, functionName: 'notes', args: [pid] }),
      read({
        address: homeChain.cfg.engine as `0x${string}`,
        abi: engineLedgerAbi,
        functionName: 'balanceOf',
        args: [pid, home.hub, CASH],
      }),
    ]);
    return accessOwed({
      owed: counted,
      ledger,
      decimals: homeCash.decimals,
      units: offer.mine,
      hubUnits: BigInt(note[8]),
    });
  }, [homeChain, home, spoke, pid, address, offer.mine, tick]);

  const inKind = useInKind(home, spoke, pid, address, offer.mine, tick);
  // Subscriptions of this wallet the note's chain has not answered. A desk from before refunds has no such list.
  const waiting = usePolled(async () => {
    if (!address) return undefined;
    const desk = { address: spoke.desk, abi: deskAbi } as const;
    const ids = await there.client
      .readContract({ ...desk, functionName: 'subsOf', args: [address as `0x${string}`] })
      .catch(() => [] as readonly `0x${string}`[]);
    if (!ids.length) return [];
    const wait = await there.client.readContract({ ...desk, functionName: 'cancelAfter' });
    const subs = await Promise.all(
      ids.map(async (id) => {
        const s = await there.client.readContract({ ...desk, functionName: 'subs', args: [id] });
        return {
          id,
          status: s[0],
          units: BigInt(s[1]),
          paid: BigInt(s[1]) * s[2],
          from: Number(s[4]) + wait,
          pid: s[5],
        };
      }),
    );
    return subs.filter((s) => s.status === PENDING && s.pid === pid);
  }, [there, spoke, pid, address, tick]);

  const now = Math.floor(Date.now() / 1000);
  const left = offer.closesAt > now && offer.cap > offer.taken ? offer.cap - offer.taken : 0n;
  const units = /^\d+$/.test(unitsIn) ? BigInt(unitsIn) : 0n;
  const cost = units * offer.price;
  const nativeSymbol = there.chain.nativeCurrency.symbol;
  const shortOfFee = !!wallet && wallet.native < wallet.fee;
  const net = owed !== undefined && owed > spoke.feeFlat ? owed - spoke.feeFlat : null;
  const homeMoney = (base: bigint) => `${fmtMoney(Number(formatUnits(base, homeCash.decimals)))}`;

  const act = async (busy: string, f: () => Promise<{ text: string; link?: string }>) => {
    setState({ busy, text: '' });
    try {
      setState({ busy: '', ...(await f()) });
      setTick((t) => t + 1);
      onDone();
    } catch (e) {
      setState({ busy: '', text: errText(e), bad: true });
    }
  };
  const write = async (req: {
    address: `0x${string}`;
    abi: unknown;
    functionName: string;
    args: readonly unknown[];
    value?: bigint;
  }) => {
    const w = await signer(spoke.chain);
    const hash = await w.writeContract({ ...req, account: w.account!, chain: w.chain } as never);
    const r = await there.client.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error('The transaction was reverted.');
    return hash;
  };
  const subscribe = () =>
    act('subscribe', async () => {
      if (!address || !wallet) throw new Error('Connect a wallet first.');
      const allowance = await there.client.readContract({
        address: spoke.cash,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [address as `0x${string}`, spoke.desk],
      });
      if (allowance < cost)
        await write({ address: spoke.cash, abi: erc20Abi, functionName: 'approve', args: [spoke.desk, cost] });
      const hash = await write({
        address: spoke.desk,
        abi: deskAbi,
        functionName: 'subscribe',
        args: [pid, units],
        value: wallet.fee,
      });
      return {
        text: `Paid ${money(cost)} on ${name} for ${units} units. ${homeName} confirms them in 20 to 40 minutes; they then show here. If the book is full or closed by then, the money comes back to this wallet.`,
        link: ccip(hash),
      };
    });
  const claim = (dest?: string) =>
    act(dest ? 'claim-home' : 'claim', async () => {
      if (!wallet) throw new Error('Connect a wallet first.');
      const hash = await write({
        address: spoke.desk,
        abi: deskAbi,
        functionName: 'claim',
        args: [pid, CASH, dest ? pad(dest as `0x${string}`, { size: 32 }) : NO_DEST],
        value: wallet.fee,
      });
      return {
        text: dest
          ? `Claim sent. ${homeName} pays ${short(dest)} in full when the message arrives: about 20 minutes.`
          : `Claim sent. The payment arrives in this wallet on ${name} in 20 to 40 minutes, less the ${homeMoney(spoke.feeFlat)} ${symbol} fee.`,
        link: ccip(hash),
      };
    });
  const cancel = (id: `0x${string}`) =>
    act(`cancel-${id}`, async () => {
      if (!wallet) throw new Error('Connect a wallet first.');
      const hash = await write({
        address: spoke.desk,
        abi: deskAbi,
        functionName: 'cancel',
        args: [id],
        value: wallet.fee,
      });
      return {
        text: `Asked ${homeName} to cancel. Its answer arrives in 20 to 40 minutes: the money comes back to this wallet, unless the units were issued in the meantime, and they then show here instead.`,
        link: ccip(hash),
      };
    });
  const claimInKind = (item: InKind, dest: `0x${string}`, where: string) =>
    act(`claim-${item.asset}`, async () => {
      if (!wallet) throw new Error('Connect a wallet first.');
      const hash = await write({
        address: spoke.desk,
        abi: deskAbi,
        functionName: 'claim',
        args: [pid, BigInt(item.asset), dest],
        value: wallet.fee,
      });
      return {
        text: `Claim sent. ${item.symbol.replace(/\.[a-z]+$/, '')} is paid to ${where} once ${homeName} has the message: 20 to 40 minutes, longer when it is released on a third chain.`,
        link: ccip(hash),
      };
    });

  return (
    <div className="stack" data-evm-desk={spoke.chain}>
      <div className="spread">
        <strong>{name}</strong>
        <span className="xs muted">
          {left > 0n ? `${left} units left, open until ${when(offer.closesAt)}` : `Closed on ${name}`}
        </span>
      </div>
      {address && wallet && (
        <p className="xs muted m-0">
          {short(address)} holds {money(wallet.cash)} and {Number(formatEther(wallet.native)).toFixed(4)} {nativeSymbol}{' '}
          on {name}.
        </p>
      )}
      {left > 0n && (
        <>
          <div className="field">
            <label htmlFor={`evm-units-${spoke.chain}`}>
              How many units? <span className="muted">(1 unit = {money(offer.price)})</span>
            </label>
            <input
              id={`evm-units-${spoke.chain}`}
              inputMode="numeric"
              value={unitsIn}
              onChange={(e) => setUnitsIn(e.target.value)}
            />
          </div>
          {units > left && (
            <p className="xs err">
              Only {left.toString()} units are left on {name}.
            </p>
          )}
          {wallet && cost > wallet.cash && <p className="xs err">This wallet holds less than {money(cost)}.</p>}
          {shortOfFee && wallet && (
            <p className="xs err">
              The CCIP fee is {Number(formatEther(wallet.fee)).toFixed(5)} {nativeSymbol}: this wallet holds less.
            </p>
          )}
          <button
            className="btn primary lg"
            disabled={
              !address || !!state.busy || units === 0n || units > left || !wallet || cost > wallet.cash || shortOfFee
            }
            onClick={subscribe}
            data-evm-subscribe={spoke.chain}
          >
            {state.busy === 'subscribe'
              ? 'Confirm in your wallet…'
              : address
                ? `Subscribe for ${money(cost)} on ${name}`
                : 'Connect a wallet to subscribe'}
          </button>
          <p className="xs muted m-0">
            Whole units only. Your wallet switches to {name}; the CCIP fee is paid in {nativeSymbol}.
          </p>
        </>
      )}
      {(waiting ?? []).map((s) => (
        <div className="stack" key={s.id} data-evm-waiting={s.id}>
          <p className="xs m-0">
            <strong>{s.units.toString()} units</strong> paid for with {money(s.paid)}: waiting for {homeName} to
            confirm.
          </p>
          {now >= s.from ? (
            <>
              <button
                className="btn"
                onClick={() => cancel(s.id)}
                disabled={!!state.busy || shortOfFee}
                data-evm-cancel={s.id}
              >
                {state.busy === `cancel-${s.id}` ? 'Confirm in your wallet…' : `Ask for the ${money(s.paid)} back`}
              </button>
              <p className="xs muted m-0">
                {homeName} has not answered in time. This asks it to cancel the subscription; its answer refunds you
                here. The CCIP fee is paid in {nativeSymbol}.
              </p>
            </>
          ) : (
            <p className="xs muted m-0">
              This usually takes 20 to 40 minutes. If there is no answer by {when(s.from)}, you can ask for the money
              back here.
            </p>
          )}
        </div>
      ))}
      {offer.mine > 0n && (
        <div className="stack" data-evm-position={spoke.chain}>
          <div className="youpay">
            <div>
              <span className="label">
                <CheckCircle2 className="i ic-11" /> You hold
              </span>
              <span className="v">{offer.mine.toString()} units</span>
            </div>
            <div>
              <span className="label">Claimable</span>
              <span className="v">{owed === undefined ? '…' : `${homeMoney(owed)} ${homeCash.symbol}`}</span>
            </div>
          </div>
          {owed !== undefined && owed > 0n && (
            <>
              <button
                className="btn primary"
                onClick={() => claim()}
                disabled={!!state.busy || net === null || shortOfFee}
                data-evm-claim={spoke.chain}
              >
                {net === null
                  ? `Too small to send to ${name} (the fee is ${homeMoney(spoke.feeFlat)} ${symbol})`
                  : `Claim ${homeMoney(net)} ${symbol} on ${name}`}
              </button>
              <p className="xs muted m-0">
                Paid in {symbol} to this wallet on {name} from notes.markets' float there, less a flat{' '}
                {homeMoney(spoke.feeFlat)} fee. Payments add up: you can wait and claim several at once. Or claim the
                full amount in {homeCash.symbol} to an address on {homeName}, with no fee:
              </p>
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
                  disabled={!!state.busy || !ADDRESS.test(homeAddr) || shortOfFee}
                >
                  Claim {homeMoney(owed)} {homeCash.symbol} there
                </button>
              </div>
            </>
          )}
          {address &&
            (inKind ?? []).map((item) => (
              <InKindClaim
                key={item.asset}
                item={item}
                spoke={spoke}
                homeName={homeName}
                wallet={address}
                busy={!!state.busy || shortOfFee}
                onClaim={claimInKind}
              />
            ))}
        </div>
      )}
      <StatusLine state={state} />
    </div>
  );
}

/**
 * The note page, investor side: shown once the issuer has opened the note to another EVM chain, or when the
 * connected wallet holds units through a desk.
 */
export function BuyFromEvm({
  homeKey,
  pid,
  homeName,
  cashToken,
}: {
  homeKey: string;
  pid: bigint;
  homeName: string;
  cashToken: string;
}) {
  const home = evmHome(homeKey);
  const { byKey } = useChains();
  const address = useAddress();
  const [tick, setTick] = useState(0);
  const offers = useOffers(home, pid, address, tick);
  const homeChain = byKey[homeKey];
  const decimals = usePolled(
    async () =>
      homeChain && ADDRESS.test(cashToken)
        ? homeChain.client.readContract({
            address: cashToken as `0x${string}`,
            abi: erc20Abi,
            functionName: 'decimals',
          })
        : undefined,
    [homeChain, cashToken],
  );
  if (!home || !homeChain || !offers?.length || decimals === undefined) return null;
  return (
    <section className="card buy stack" data-buy-from-evm>
      <h2>
        <Globe className="i" /> Buy from another chain
      </h2>
      <p className="xs muted m-0">
        Pay the stablecoin of the chain you are on, once. Your units are held for your wallet on {homeName}, and you
        claim what the note pays from the same chain. Each step crosses chains over Chainlink CCIP and takes 20 to 40
        minutes.
      </p>
      {offers.map((o) => (
        <DeskPanel
          key={o.spoke.chain}
          home={home}
          offer={o}
          pid={pid}
          homeName={homeName}
          homeCash={{ symbol: cashSymbol(homeChain.cfg, cashToken), decimals }}
          onDone={() => setTick((t) => t + 1)}
        />
      ))}
    </section>
  );
}

/**
 * The note page, issuer side: open the note to the other EVM chains. The issuer becomes the note's sponsor at the
 * hub, sets how many units each chain may sell, and lends the hub a float: the hub subscribes with it on the
 * investors' behalf, and the note pays it straight back to the issuer. What each chain raised waits there for the
 * issuer to claim, in that chain's stablecoin.
 */
export function OpenToEvm({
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
  const home = evmHome(homeKey);
  const address = useAddress();
  const signer = useSigner();
  const { byKey } = useChains();
  const homeChain = byKey[homeKey];
  const [tick, setTick] = useState(0);
  const [caps, setCaps] = useState<Record<string, string>>({});
  const [float, setFloat] = useState('');
  const [state, setState] = useState<Status>(idle);
  const view = usePolled(async () => {
    if (!home || !homeChain || !ADDRESS.test(cashToken)) return undefined;
    const read = homeChain.client.readContract;
    const [n, decimals, ...spokes] = await Promise.all([
      read({ address: home.hub, abi: hubAbi, functionName: 'notes', args: [pid] }),
      read({ address: cashToken as `0x${string}`, abi: erc20Abi, functionName: 'decimals' }),
      ...home.spokes.map((s) =>
        read({ address: home.hub, abi: hubAbi, functionName: 'spokes', args: [pid, s.selector] }),
      ),
    ]);
    return {
      sponsor: n[0],
      unitPrice: n[6],
      float: n[7],
      decimals,
      spokes: spokes.map((s) => ({ cap: BigInt(s[0]), sold: BigInt(s[1]), closesAt: Number(s[2]), proceeds: s[4] })),
    };
  }, [home, homeChain, pid, cashToken, tick]);

  if (!home || !homeChain || !address || !view) return null;
  const hub = home.hub;
  const sponsored = !ZERO.test(view.sponsor);
  if (sponsored && view.sponsor.toLowerCase() !== address) return null;
  if (!sponsored && subscribeStep === null) return null;
  // A spoke's book closes ahead of the note's own by the time a message takes to arrive.
  const closesAt = Math.max(0, bookCloses - 45 * 60);
  const tooLate = closesAt <= Date.now() / 1000;
  const unitPrice = sponsored ? view.unitPrice : 10n ** BigInt(view.decimals);
  const symbol = cashSymbol(homeChain.cfg, cashToken);
  const homeMoney = (base: bigint) => `${fmtMoney(Number(formatUnits(base, view.decimals)))} ${symbol}`;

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
    const r = await homeChain.client.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error('The transaction was reverted.');
    return hash;
  };
  const messageFee = async (s: EvmSpoke) =>
    ((await homeChain.client.readContract({
      address: home.gateway,
      abi: quoteAbi,
      functionName: 'quoteHubSend',
      args: [s.selector, ANY_MESSAGE],
    })) *
      12n) /
    10n;
  const capOf = (s: EvmSpoke) => caps[s.chain] ?? String(Math.max(0, Math.floor(unsold)));
  const nameOf = (s: EvmSpoke) => byKey[s.chain]?.cfg.name ?? s.chain;
  const sponsor = () =>
    act('sponsor', async () => {
      await write({ functionName: 'sponsor', args: [pid, BigInt(issuerRole), subscribeStep!, 0, 1, unitPrice] });
      return 'You are this note’s sponsor at the hub. Now open it to a chain.';
    });
  const openSpoke = (s: EvmSpoke, sold: bigint, cap: string) =>
    act(`open-${s.chain}`, async () => {
      if (!/^\d+$/.test(cap) || BigInt(cap) === 0n) throw new Error(`Enter how many units ${nameOf(s)} may sell.`);
      if (BigInt(cap) < sold) throw new Error(`${nameOf(s)} has sold ${sold} units already: the cap cannot be lower.`);
      // The same number of dollars per unit, in the spoke cash's own decimals.
      const price = (unitPrice * 10n ** BigInt(s.cashDecimals)) / 10n ** BigInt(view.decimals);
      await write({
        functionName: 'openSpoke',
        args: [pid, s.selector, price, BigInt(cap), BigInt(closesAt)],
        value: await messageFee(s),
      });
      return `Sent. ${nameOf(s)} shows the note in about 20 minutes: ${cap} units, open until ${when(closesAt)}.`;
    });
  const lend = () =>
    act('float', async () => {
      const amount = parseUnits(float || '0', view.decimals);
      if (amount <= 0n) throw new Error('Enter an amount to lend.');
      const token = cashToken as `0x${string}`;
      const allowance = await homeChain.client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [address as `0x${string}`, hub],
      });
      if (allowance < amount)
        await write({ address: token, abi: erc20Abi, functionName: 'approve', args: [hub, amount] });
      await write({ functionName: 'fundFloat', args: [pid, amount] });
      return `Lent ${homeMoney(amount)} to the hub.`;
    });
  const takeBack = () =>
    act('unfloat', async () => {
      await write({ functionName: 'withdrawFloat', args: [pid, view.float] });
      return `Took ${homeMoney(view.float)} of float back.`;
    });
  const claimProceeds = (s: EvmSpoke, proceeds: bigint) =>
    act(`proceeds-${s.chain}`, async () => {
      await write({
        functionName: 'claimProceeds',
        args: [pid, s.selector, pad(address as `0x${string}`, { size: 32 })],
        value: await messageFee(s),
      });
      const there = byKey[s.chain];
      return `Sent. ${fmtMoney(Number(formatUnits(proceeds, s.cashDecimals)))} ${cashSymbol(there?.cfg, s.cash)} is paid to ${short(address)} on ${nameOf(s)} in about 20 minutes.`;
    });

  return (
    <section className="card stack" data-open-to-evm>
      <h2>
        <Globe className="i" /> Open this note to other chains
      </h2>
      <p className="xs muted m-0">
        Investors on another chain pay its stablecoin there and never touch {homeName}. Their units are issued here to a
        hub that holds them for their wallets. You fund payments here as usual; what each chain raised waits there for
        you to claim.
      </p>
      {!sponsored ? (
        <button className="btn primary" onClick={sponsor} disabled={!!state.busy || tooLate} data-evm-sponsor>
          {tooLate ? 'Too close to the end of the book to open another chain' : 'Start: become the sponsor'}
        </button>
      ) : (
        <>
          {home.spokes.map((s, i) => {
            const v = view.spokes[i]!;
            const there = byKey[s.chain];
            const raised = `${fmtMoney(Number(formatUnits(v.proceeds, s.cashDecimals)))} ${cashSymbol(there?.cfg, s.cash)}`;
            return (
              <div key={s.chain} className="stack" data-evm-spoke={s.chain}>
                <div className="spread">
                  <strong>{nameOf(s)}</strong>
                  <span className="xs muted">
                    {v.cap > 0n ? `${v.sold} of ${v.cap} units sold, open until ${when(v.closesAt)}` : 'not open yet'}
                  </span>
                </div>
                {!tooLate && (
                  <div className="row gap-8 flex-wrap">
                    <label className="field" htmlFor={`evm-cap-${s.chain}`}>
                      <span className="lbl">Units {nameOf(s)} may sell</span>
                      <input
                        id={`evm-cap-${s.chain}`}
                        inputMode="numeric"
                        value={capOf(s)}
                        onChange={(e) => setCaps((c) => ({ ...c, [s.chain]: e.target.value }))}
                      />
                    </label>
                    <button
                      className="btn primary"
                      onClick={() => openSpoke(s, v.sold, capOf(s))}
                      disabled={!!state.busy}
                      data-evm-open={s.chain}
                    >
                      {v.cap > 0n ? 'Change' : `Open until ${when(closesAt)}`}
                    </button>
                  </div>
                )}
                {v.proceeds > 0n && (
                  <button
                    className="btn"
                    onClick={() => claimProceeds(s, v.proceeds)}
                    disabled={!!state.busy}
                    data-evm-proceeds={s.chain}
                  >
                    Claim {raised} on {nameOf(s)}
                  </button>
                )}
              </div>
            );
          })}
          <div className="row gap-8 flex-wrap">
            <label className="field" htmlFor="evm-float">
              <span className="lbl">Lend the hub ({symbol})</span>
              <input id="evm-float" inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} />
            </label>
            <button className="btn" onClick={lend} disabled={!!state.busy} data-evm-float>
              Lend
            </button>
            {view.float > 0n && (
              <button className="btn" onClick={takeBack} disabled={!!state.busy}>
                Take {homeMoney(view.float)} back
              </button>
            )}
          </div>
          <p className="xs muted m-0">
            The float is your own {symbol}, used to subscribe for investors on other chains. Each subscription pays you
            at once inside the note, so the float needed is the largest burst of orders, not the raise; the issuer bot
            lends it again for you. What a chain raised is paid to your own address on that chain.
          </p>
        </>
      )}
      <StatusLine state={state} />
    </section>
  );
}

/** The portfolio: what the wallet holds through the desks on other chains, per note, with a link to claim. */
export function EvmHoldings({
  address,
  notes,
  noteLink,
}: {
  address: string;
  /** The notes to look for: their chain and number. */
  notes: { chain: string; pid: string | number }[];
  noteLink: (homeKey: string, pid: bigint) => string;
}) {
  const { byKey } = useChains();
  const key = notes.map((n) => `${n.chain}:${n.pid}`).join(',');
  const held = usePolled(async () => {
    const reads: Promise<{ home: string; spoke: EvmSpoke; pid: bigint; units: bigint }>[] = [];
    for (const n of notes)
      for (const spoke of evmHome(n.chain)?.spokes ?? []) {
        const there = byKey[spoke.chain];
        if (!there) continue;
        const pid = BigInt(n.pid);
        reads.push(
          there.client
            .readContract({
              address: spoke.desk,
              abi: deskAbi,
              functionName: 'unitsOf',
              args: [pid, address as `0x${string}`],
            })
            .then((u) => ({ home: n.chain, spoke, pid, units: BigInt(u) })),
        );
      }
    return (await Promise.all(reads)).filter((h) => h.units > 0n);
  }, [key, address, byKey]);
  if (!held?.length) return null;
  return (
    <div className="xc-panel stack" data-evm-bought>
      <strong>Bought from another chain</strong>
      <p className="xs muted m-0">
        Notes bought with another chain's stablecoin. The units are held for this wallet on the note's own chain; open a
        note to claim what it has paid.
      </p>
      {held.map((h) => (
        <div key={`${h.home}:${h.pid}:${h.spoke.chain}`} className="spread small" data-evm-holding={h.pid.toString()}>
          <span>
            <span className="num">{h.units.toString()}</span> units of note {h.pid.toString()} on{' '}
            {byKey[h.home]?.cfg.name ?? h.home}, bought on {byKey[h.spoke.chain]?.cfg.name ?? h.spoke.chain}
          </span>
          <Link className="btn sm" to={noteLink(h.home, h.pid)}>
            Open and claim
          </Link>
        </div>
      ))}
    </div>
  );
}
