/**
 * Investing in a note from Solana (docs/SOLANA.md part 2, docs/HUB-AND-SPOKES.md) as the generated configs, the bots
 * and the app see it: the `access` part of the deployment record (deployments/solana/<cluster>.json, written by
 * scripts/deploy-hub.sh), what is served from it, and how the notes_access program's accounts are read. Pure: no
 * file or network access here.
 *
 * On Solana: the notes_access program takes the cluster's USDC for a note, keeps it until the hub confirms the
 * units, and records each wallet's position. At home: the NoteHub holds those units behind its own HomeGatewayV3
 * (the collateral gateway's Solana peer is the vault; a gateway has one peer per chain) and pays claims, on Solana
 * through the route (USDC over CCIP, a flat fee) or to a home-chain address.
 *
 * One program serves several home chains. The record's own home chain is the first (`access.home`); the others are
 * under `access.homes`, by chain key. A home without a route pays claims at home only.
 */
import { XC_CHAINS } from './crosschain';
import { CASH_TOKENS, type NoteChain } from './products/params';
import {
  bytes32ToSolana,
  isSolanaAddress,
  leUint,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  SOLANA_RPC,
  solanaToBytes32,
} from './products/solana-stocks';
import {
  checkSolanaDeployment,
  servedSolana,
  solanaChainOf,
  type ServedSolana,
  type SolanaDeployment,
} from './solana-vault';

/** Circle's USDC mint per Solana cluster: what CCIP carries to and from Base, so what a spoke there is paid in. */
export const SOLANA_USDC: Record<string, { mint: string; decimals: number }> = {
  [SOLANA_DEVNET]: { mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', decimals: 6 },
  [SOLANA_MAINNET]: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
};

/** The `access` part of deployments/solana/<cluster>.json. */
export interface SolanaAccessRecord {
  status?: string;
  note?: string;
  /** The notes_access program and its PDAs: state, inbox, the token authority, the CCIP sender. */
  program: string;
  state: string;
  inbox: string;
  vault: string;
  sender: string;
  /** What investors pay in on Solana. */
  cashMint: string;
  home: {
    /** The hub's own HomeGatewayV3, the NoteHub and the conversion route for the home cash. */
    gateway: string;
    hub: string;
    route: string;
    /** The home cash the route carries (USDC on Base). */
    cash: string;
    owner?: string;
    block?: number;
    /** The route's flat fee per claim, in the cash token's base units. */
    routeFee: string;
    [k: string]: unknown;
  };
  /** Other home chains the same program serves, by chain key. */
  homes?: Record<string, SolanaAccessHome>;
  [k: string]: unknown;
}

/** A home chain other than the record's own: its hub, and its inbox in the program. */
export interface SolanaAccessHome {
  gateway: string;
  hub: string;
  /** The conversion route for claims paid on Solana; absent: claims are paid on the home chain only. */
  route?: string;
  cash: string;
  routeFee?: string;
  /** The home's inbox in the program (PDA ["inbox", selector LE]). */
  inbox: string;
  block?: number;
  [k: string]: unknown;
}

export const solanaAccessOf = (x: SolanaDeployment): SolanaAccessRecord | undefined =>
  x.access as SolanaAccessRecord | undefined;

/**
 * What is wrong with a record's `access` part (empty: nothing, or no such part). Checked on top of
 * checkSolanaDeployment: the cash on both sides is the USDC CCIP carries on the lane, the hub's gateway is not the
 * collateral gateway, and addresses are well formed.
 */
export function checkSolanaAccess(x: SolanaDeployment): string[] {
  const a = solanaAccessOf(x);
  if (!a) return [];
  const e: string[] = [];
  const chain = solanaChainOf(x);
  for (const k of ['program', 'state', 'inbox', 'vault', 'sender', 'cashMint'] as const)
    if (!isSolanaAddress(a[k])) e.push(`access ${k} is not a Solana address`);
  const usdc = SOLANA_USDC[chain];
  if (!usdc) e.push(`no USDC mint known on ${chain}`);
  else if (a.cashMint !== usdc.mint) e.push(`access cash mint ${a.cashMint} is not USDC on ${chain} (${usdc.mint})`);
  if (a.program === x.solana?.program) e.push('access program is the collateral vault');
  const addr = /^0x[0-9a-fA-F]{40}$/;
  for (const k of ['gateway', 'hub', 'route', 'cash'] as const)
    if (!addr.test(a.home?.[k] ?? '')) e.push(`access home ${k} is not an address`);
  if (e.length) return e;
  if (a.home.gateway.toLowerCase() === x.home.gateway.toLowerCase())
    e.push('the hub needs its own gateway: access home gateway is the collateral gateway');
  const cash = CASH_TOKENS[x.home.chain];
  if (!cash || a.home.cash.toLowerCase() !== cash.toLowerCase())
    e.push(`access home cash ${a.home.cash} is not the cash of ${x.home.chain}`);
  if (!/^\d+$/.test(a.home.routeFee ?? '')) e.push('access route fee is not a number');
  for (const [key, h] of Object.entries(a.homes ?? {})) {
    if (key === x.home.chain) e.push(`access homes names the record's own home chain ${key}`);
    if (!XC_CHAINS[key as NoteChain]) e.push(`access home ${key} is not a note chain`);
    for (const k of ['gateway', 'hub', 'cash'] as const)
      if (!addr.test(h?.[k] ?? '')) e.push(`access home ${key} ${k} is not an address`);
    if (h?.route !== undefined && !addr.test(h.route)) e.push(`access home ${key} route is not an address`);
    if (!isSolanaAddress(h?.inbox)) e.push(`access home ${key} inbox is not a Solana address`);
    const c = CASH_TOKENS[key];
    if (c && h?.cash && h.cash.toLowerCase() !== c.toLowerCase())
      e.push(`access home ${key} cash ${h.cash} is not the cash of ${key}`);
  }
  return e;
}

/** What the app gets as a served Solana entry's `access` (undefined: investing from Solana is not offered). */
export function servedSolanaAccess(x: SolanaDeployment) {
  const a = solanaAccessOf(x);
  if (!a || checkSolanaDeployment(x).length || checkSolanaAccess(x).length) return undefined;
  const chain = solanaChainOf(x);
  return {
    chain,
    rpc: SOLANA_RPC[chain],
    selector: x.solana.selector,
    router: x.solana.router,
    program: a.program,
    state: a.state,
    inbox: a.inbox,
    vault: a.vault,
    sender: a.sender,
    cashMint: a.cashMint,
    cashDecimals: SOLANA_USDC[chain].decimals,
    cashSymbol: 'USDC',
    homeSelector: x.home.selector,
    /** The program's first home: its accounts have no home in their addresses (accessHomeTag). */
    firstHomeSelector: x.home.selector,
    gateway: a.home.gateway,
    hub: a.home.hub,
    /** Empty: no route, claims are paid on the home chain only. */
    route: a.home.route as string,
    cash: a.home.cash,
    routeFee: a.home.routeFee,
    hubBlock: a.home.block ?? 0,
  };
}
export type ServedSolanaAccess = NonNullable<ReturnType<typeof servedSolanaAccess>>;

/**
 * Investing from Solana in notes of the home chain `key`, per cluster whose program serves it: the record's own
 * home, or one of its `access.homes`.
 */
export function servedSolanaAccessFor(sols: readonly SolanaDeployment[], key: string): ServedSolanaAccess[] {
  const out: ServedSolanaAccess[] = [];
  for (const x of sols) {
    const first = servedSolanaAccess(x);
    if (!first) continue;
    if (x.home.chain === key) out.push(first);
    const h = solanaAccessOf(x)?.homes?.[key];
    const chain = XC_CHAINS[key as NoteChain];
    if (!h || !chain || x.home.chain === key) continue;
    out.push({
      ...first,
      inbox: h.inbox,
      homeSelector: chain.selector,
      gateway: h.gateway,
      hub: h.hub,
      route: h.route ?? '',
      cash: h.cash,
      routeFee: h.routeFee ?? '0',
      hubBlock: h.block ?? 0,
    });
  }
  return out;
}

/** The home's part of its accounts' addresses: nothing for the program's first home, the selector (LE) otherwise. */
export function accessHomeTag(cfg: { homeSelector: string; firstHomeSelector: string }): Uint8Array {
  if (cfg.homeSelector === cfg.firstHomeSelector) return new Uint8Array(0);
  const out = new Uint8Array(8);
  let n = BigInt(cfg.homeSelector);
  for (let i = 0; i < 8; i++, n >>= 8n) out[i] = Number(n & 0xffn);
  return out;
}

// --- Ids ----------------------------------------------------------------------------------------------------------

const hexOf = (b: Uint8Array, at = 0, len = b.length - at): `0x${string}` =>
  `0x${Array.from(b.subarray(at, at + len), (x) => x.toString(16).padStart(2, '0')).join('')}`;

/** A note's id as the hub's messages and the program's accounts carry it: 32 bytes, big-endian. */
export function accessPidBytes(pid: bigint | number | string): Uint8Array {
  const n = BigInt(pid);
  if (n < 0n || n >> 256n) throw new Error(`not a note id: ${pid}`);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[31 - i] = Number((n >> BigInt(i * 8)) & 0xffn);
  return out;
}
const pidOf = (b: Uint8Array, at: number): bigint => BigInt(hexOf(b, at, 32));

/** How the hub names a Solana wallet: its 32-byte key (NoteHub.holderKey's `holder`). */
export const accessHolder = (wallet: string): `0x${string}` => solanaToBytes32(wallet);

// --- Accounts -----------------------------------------------------------------------------------------------------

/** A note offered on Solana (PDA ["note", home tag, pid]). Amounts in the cash mint's base units, units whole. */
export interface AccessNote {
  pid: bigint;
  price: bigint;
  cap: bigint;
  closesAt: number;
  /** Units confirmed by the hub, and units paid for that await its answer. */
  sold: bigint;
  pending: bigint;
  /** Cash of confirmed subscriptions the sponsor has not claimed yet. */
  proceeds: bigint;
}

/** Note: 8-byte discriminator, pid (32), price, cap, closes_at, sold, pending, proceeds (8 each). */
export function decodeAccessNote(d: Uint8Array): AccessNote | null {
  if (d.length < 88) return null;
  return {
    pid: pidOf(d, 8),
    price: leUint(d, 40, 8),
    cap: leUint(d, 48, 8),
    closesAt: Number(BigInt.asIntN(64, leUint(d, 56, 8))),
    sold: leUint(d, 64, 8),
    pending: leUint(d, 72, 8),
    proceeds: leUint(d, 80, 8),
  };
}

/** Units of a note still for sale on Solana now (0 once its book there has closed). */
export const accessUnitsLeft = (n: AccessNote, nowSec: number): bigint =>
  n.price === 0n || nowSec > n.closesAt || n.sold + n.pending >= n.cap ? 0n : n.cap - n.sold - n.pending;

export type AccessSubStatus = 'pending' | 'confirmed' | 'refunded';
/** A subscription (PDA ["sub", nonce u64 LE]). */
export interface AccessSub {
  id: `0x${string}`;
  pid: bigint;
  holder: string;
  units: bigint;
  cash: bigint;
  status: AccessSubStatus;
  /** When it was sent, or when the hub was last asked to cancel it (unix seconds; 0 on an account from before). */
  askedAt: number;
  /** The note's home chain selector (0 on an account from before: the program's first home). */
  home: bigint;
}
/** How long a subscription waits for the hub's answer before a cancel may be asked, seconds (the program's). */
export const ACCESS_CANCEL_AFTER = 3600;

/**
 * Sub: 8-byte discriminator, id, pid, holder (32 each), units, cash (8 each), status (1), asked_at (8), home (8);
 * the last two are absent on an account made before cancels and several homes existed.
 */
export function decodeAccessSub(d: Uint8Array): AccessSub | null {
  if (d.length < 121) return null;
  const status = ({ 1: 'pending', 2: 'confirmed', 3: 'refunded' } as const)[d[120]];
  if (!status) return null;
  return {
    id: hexOf(d, 8, 32),
    pid: pidOf(d, 40),
    holder: bytes32ToSolana(hexOf(d, 72, 32)),
    units: leUint(d, 104, 8),
    cash: leUint(d, 112, 8),
    status,
    askedAt: d.length >= ACCESS_SUB_SIZE ? Number(leUint(d, 121, 8)) : 0,
    home: d.length >= ACCESS_SUB_SIZE ? leUint(d, 129, 8) : 0n,
  };
}
/** Whether a subscription belongs to the home `cfg` is for. */
export const accessSubIsOf = (s: AccessSub, cfg: { homeSelector: string; firstHomeSelector: string }): boolean =>
  (s.home === 0n ? cfg.firstHomeSelector : s.home.toString()) === cfg.homeSelector;
/** Where a Sub account's holder sits, for a getProgramAccounts filter. */
export const ACCESS_SUB_HOLDER_OFFSET = 72;
export const ACCESS_SUB_SIZE = 137;
/** A Sub account made before cancels existed: listed too, never cancellable. */
export const ACCESS_SUB_SIZE_V1 = 121;

/** A wallet's units of a note (PDA ["pos", home tag, pid, holder]; the address alone tells the home): 8-byte discriminator, pid, holder, units. */
export interface AccessPosition {
  pid: bigint;
  holder: string;
  units: bigint;
}
export function decodeAccessPosition(d: Uint8Array): AccessPosition | null {
  if (d.length < 80) return null;
  return { pid: pidOf(d, 8), holder: bytes32ToSolana(hexOf(d, 40, 32)), units: leUint(d, 72, 8) };
}
export const ACCESS_POSITION_HOLDER_OFFSET = 40;
export const ACCESS_POSITION_SIZE = 80;

export type AccessMessageKind = 'open' | 'confirmed' | 'proceeds';
/** A hub message in the program's inbox, applied (done) or waiting for anyone to apply it. */
export interface AccessInboxEntry {
  index: number;
  kind: AccessMessageKind;
  id: `0x${string}`;
  /** PROCEEDS: the recipient wallet. */
  account: string | null;
  pid: bigint;
  /** OPEN: price per unit. CONFIRMED: units issued (0: refused). PROCEEDS: cash to pay. */
  amount: bigint;
  /** OPEN: the cap and the closing time. */
  a: bigint;
  b: bigint;
  done: boolean;
}

const ENTRY = 122;
/** Inbox: 8-byte discriminator, next u8, received u64, then a vector of 122-byte entries. */
export function decodeAccessInbox(d: Uint8Array): AccessInboxEntry[] {
  if (d.length < 21) return [];
  const n = Number(leUint(d, 17, 4));
  const out: AccessInboxEntry[] = [];
  for (let i = 0; i < n && 21 + (i + 1) * ENTRY <= d.length; i++) {
    const at = 21 + i * ENTRY;
    const kind = ({ 16: 'open', 17: 'confirmed', 18: 'proceeds' } as const)[d[at]];
    if (!kind) continue;
    const account = hexOf(d, at + 33, 32);
    out.push({
      index: i,
      kind,
      id: hexOf(d, at + 1, 32),
      account: /^0x0+$/.test(account) ? null : bytes32ToSolana(account),
      pid: pidOf(d, at + 65),
      amount: leUint(d, at + 97, 8),
      a: leUint(d, at + 105, 8),
      b: leUint(d, at + 113, 8),
      done: d[at + 121] === 1,
    });
  }
  return out;
}

/** The nonce a subscription's or a claim's id ends with (its Sub account is PDA ["sub", nonce LE]). */
export const accessNonceOf = (id: string): bigint => BigInt(`0x${id.slice(-16)}`);

/**
 * What a claim paid on Solana brings: the amount less the route's flat fee, or null when the amount does not
 * cover the fee (the claim would stay owed: claim to a home address instead, or wait for more payments).
 */
export const accessClaimNet = (owed: bigint, routeFee: bigint): bigint | null =>
  owed > routeFee ? owed - routeFee : null;

/**
 * What the hub owes a holder on another chain in one asset, in the token's base units: what it has counted for them
 * already (`owed`) plus their share of what the note has paid the hub since. `ledger` is the hub's balance in the
 * engine (10 decimals). A collateral receipt stays in the engine until each claim, so only what exceeds `held` (the
 * hub's heldInKind) is new; any other token is withdrawn whole at the next collection.
 */
export function accessOwed(o: {
  owed: bigint;
  ledger: bigint;
  decimals: number;
  units: bigint;
  hubUnits: bigint;
  receipt?: boolean;
  held?: bigint;
}): bigint {
  const base =
    o.ledger <= 0n
      ? 0n
      : o.decimals >= 10
        ? o.ledger * 10n ** BigInt(o.decimals - 10)
        : o.ledger / 10n ** BigInt(10 - o.decimals);
  const held = o.receipt ? (o.held ?? 0n) : 0n;
  const fresh = base > held ? base - held : 0n;
  return o.owed + (o.hubUnits > 0n ? (fresh * o.units) / o.hubUnits : 0n);
}

/**
 * What a claim of a collateral receipt releases: the engine's ledger pays whole multiples of 1e-10, so a token with
 * more decimals leaves the remainder owed.
 */
export const accessReleasable = (owed: bigint, decimals: number): bigint =>
  decimals > 10 ? owed - (owed % 10n ** BigInt(decimals - 10)) : owed;

/** A served Solana entry (servedSolana) with what investing from that cluster needs, when it is offered. */
export type ServedSolanaEntry = ServedSolana & { access?: ServedSolanaAccess };

/** servedSolana for the home chain `key`, each entry with its `access` when the record has a valid one. */
export function servedSolanaEntries(sols: readonly SolanaDeployment[], key: string): ServedSolanaEntry[] {
  const mine = sols.filter((s) => s.home.chain === key);
  return servedSolana(mine, key).map((entry, i) => {
    const access = servedSolanaAccess(mine[i]);
    return access ? { ...entry, access } : entry;
  });
}

// --- The hub at home ----------------------------------------------------------------------------------------------

/** NoteHub.sol, as much as the bots, the scripts and the app call (human-readable; parse with viem's parseAbi). */
export const NOTE_HUB_ABI = [
  'function notes(uint256 pid) view returns (address sponsor, uint16 subscribeStep, uint8 noteAsset, uint8 cashAsset, address cash, address noteToken, uint128 unitPrice, uint128 float, uint64 units)',
  'function spokes(uint256 pid, uint64 chainSelector) view returns (uint64 cap, uint64 sold, uint64 closesAt, uint128 price, uint128 proceeds)',
  'function subs(bytes32 id) view returns (uint8 status, uint64 chainSelector, uint64 units, uint256 pid, bytes32 holder)',
  'function unitsOf(bytes32 key) view returns (uint64)',
  'function holderKey(uint256 pid, uint64 chainSelector, bytes32 holder) pure returns (bytes32)',
  'function owed(uint256 pid, uint64 chainSelector, bytes32 holder, uint256 asset) view returns (uint256)',
  'function paidPerUnit(uint256 pid, uint256 asset) view returns (uint256)',
  'function heldInKind(uint256 pid, uint256 asset) view returns (uint256)',
  'function routes(uint64 chainSelector, address token) view returns (address)',
  'function replyQueue() view returns (uint256 pending, uint256 head, uint256 queued, uint256 pool, uint256 nextFee)',
  'function gateway() view returns (address)',
  'function sponsor(uint256 pid, uint256 role, uint16 subscribeStep, uint8 noteAsset, uint8 cashAsset, uint128 unitPrice)',
  'function openSpoke(uint256 pid, uint64 chainSelector, uint128 price, uint64 cap, uint64 closesAt) payable',
  'function fundFloat(uint256 pid, uint128 amount)',
  'function withdrawFloat(uint256 pid, uint128 amount)',
  'function claimProceeds(uint256 pid, uint64 chainSelector, bytes32 dest) payable',
  'function retry(bytes32 id)',
  'function collect(uint256 pid, uint256 asset)',
  'function flush(uint256 maxItems) payable returns (uint256 sent)',
  'event NoteSponsored(uint256 indexed pid, address indexed sponsor, uint16 subscribeStep, address cash, uint256 unitPrice)',
  'event SpokeOpened(uint256 indexed pid, uint64 indexed chainSelector, uint256 price, uint64 cap, uint64 closesAt, bytes32 messageId)',
  'event SubscriptionWaiting(bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint64 units)',
  'event SubscriptionConfirmed(bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint64 units)',
  'event SubscriptionRefused(bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint64 units)',
  'event ReplySent(uint256 indexed index, bytes32 messageId, uint256 fee)',
  'event ClaimPaid(bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint256 asset, uint256 amount, uint256 fee, bytes32 dest, bool atHome)',
  'event ClaimNotPaid(bytes32 indexed id, uint256 indexed pid, uint64 indexed chainSelector, bytes32 holder, uint256 asset, uint256 owed)',
  'event ProceedsClaimed(uint256 indexed pid, uint64 indexed chainSelector, bytes32 dest, uint256 amount, bytes32 messageId)',
] as const;

/** The most answers one flush sends (each is a CCIP send: about 0.3M gas). */
export const HUB_MAX_FLUSH = 8;

/**
 * How the hub's queued answers get sent: how many now, and how much native to send along when the hub's own
 * balance does not cover them (0: it does; `fund` false: never add any, send only what the balance pays).
 */
export function planHubFlush(
  q: { pending: bigint; pool: bigint; nextFee: bigint },
  opts: { fund: boolean; max?: number } = { fund: true },
): { items: number; value: bigint } | null {
  if (q.pending === 0n) return null;
  const items = Number(q.pending < BigInt(opts.max ?? HUB_MAX_FLUSH) ? q.pending : BigInt(opts.max ?? HUB_MAX_FLUSH));
  // A tenth more than the quote: the fee moves between the read and the send; the hub keeps what is not used.
  const need = (q.nextFee * BigInt(items) * 11n) / 10n;
  if (q.pool >= need) return { items, value: 0n };
  if (!opts.fund) return q.pool >= q.nextFee ? { items: Number(q.pool / (q.nextFee || 1n)) || 1, value: 0n } : null;
  return { items, value: need - q.pool };
}

/**
 * The float a sponsor's bot lends so waiting subscriptions go through (docs/HUB-AND-SPOKES.md: a subscription pays
 * the issuer at once, so the same cash is lent again). Given what waits (whole units), the price of a unit at home,
 * the float already at the hub, the sponsor's cash inside the note (withdrawable) and in its wallet: what to
 * withdraw from the note, what to lend, and which subscriptions to retry (oldest first, as many as the cash covers).
 */
export function planHubFloat(i: {
  waiting: ReadonlyArray<{ id: string; units: bigint }>;
  unitPrice: bigint;
  float: bigint;
  inNote: bigint;
  inWallet: bigint;
}): { withdraw: bigint; fund: bigint; retry: string[] } {
  let have = i.float + i.inNote + i.inWallet;
  let cost = 0n;
  const retry: string[] = [];
  for (const w of i.waiting) {
    const c = w.units * i.unitPrice;
    if (c > have) break; // in order: the hub would refuse a later one first otherwise
    have -= c;
    cost += c;
    retry.push(w.id);
  }
  const fund = cost > i.float ? cost - i.float : 0n;
  // The wallet first; the note's cash only for what the wallet lacks.
  const withdraw = fund > i.inWallet ? fund - i.inWallet : 0n;
  return { withdraw, fund, retry };
}
