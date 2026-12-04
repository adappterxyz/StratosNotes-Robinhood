/**
 * Tokenized stocks on Solana (xStocks: TSLAx…) as collateral locked on Solana for a note on another chain
 * (docs/SOLANA.md). Solana is an ASSET chain only: no note runs there. The tokens stay in the notes_vault program;
 * the note's home chain holds receipts (TSLAx.sol) that Chainlink CCIP mints.
 *
 * An xStock is a Token-2022 mint with the scaled UI amount extension: one token stands for `multiplier` shares, and
 * the issuer raises the multiplier on a split or a reinvested dividend, announcing the new value and when it takes
 * effect. It is valued like any stock token here (docs/CORPORATE-ACTIONS.md): share price x its multiplier, the
 * share price being Chainlink's feed of Robinhood's token / Robinhood's multiplier. The multiplier is read from the
 * mint account over Solana JSON-RPC (solanaMintBody, decodeSolanaMints); the reading has the same shape as an EVM
 * stock token's (TokenReading), so the keeper's corporate-action hold applies unchanged.
 *
 * On devnet the mints are notes.markets' own test copies (same program, decimals and extension as the real ones):
 * moving to mainnet is a change of mint address.
 */
import type { TokenReading } from '../feed-rpc';
import { MULTIPLIER_BOUNDS, MULTIPLIER_STALENESS, type FeedSpec } from './base-stocks';
import type { CatalogueSymbol } from './feeds-catalogue';

/** The asset chain's key (a term sheet's collateralChain), and the feedChain of a mint multiplier reference. */
export const SOLANA_DEVNET = 'solana-devnet';
export const SOLANA_MAINNET = 'solana-mainnet';
export const isSolanaChain = (c: string | null | undefined): boolean => c === SOLANA_DEVNET || c === SOLANA_MAINNET;

/** Solana JSON-RPC endpoints the keeper reads mints and the vault from (public; a paid one can replace them). */
export const SOLANA_RPC: Record<string, string> = {
  [SOLANA_DEVNET]: 'https://api.devnet.solana.com',
  [SOLANA_MAINNET]: 'https://api.mainnet-beta.solana.com',
};
export const SOLANA_EXPLORER = (kind: 'address' | 'tx', id: string, chain: string = SOLANA_DEVNET): string =>
  `https://explorer.solana.com/${kind}/${id}${chain === SOLANA_DEVNET ? '?cluster=devnet' : ''}`;

export type XStockSymbol = 'TSLAx';

export interface XStock {
  /** The token's symbol on Solana, also its collateral valuation key (never the share's ticker). */
  symbol: XStockSymbol;
  /** The share it represents: the catalogue feed that prices it. */
  ticker: CatalogueSymbol;
  name: string;
  decimals: number;
  /** The mint notes.markets uses on devnet (its own test copy), base58. */
  mint: string;
  /** The real mint on Solana mainnet (read 2026-12-03: Token-2022, 8 decimals, scaled UI amount, pausable). */
  mainnetMint: string;
}

export const XSTOCKS: Record<XStockSymbol, XStock> = {
  TSLAx: {
    symbol: 'TSLAx',
    ticker: 'TSLA',
    name: 'Tesla xStock',
    decimals: 8,
    mint: '4SvdB6QW7USiEsgwed8VKAxhJBarKk4SzQmnyUWkLR3V',
    mainnetMint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB',
  },
};
export const XSTOCK_SYMBOLS = Object.keys(XSTOCKS) as XStockSymbol[];
export const isXStockSymbol = (s: string): s is XStockSymbol => s in XSTOCKS;

// --- Solana addresses -------------------------------------------------------------------------------------------

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** A base58 Solana address as its 32 bytes in hex (0x + 64): the form the gateway and oracle references use. */
export function solanaToBytes32(address: string): `0x${string}` {
  let n = 0n;
  for (const ch of address) {
    const d = B58.indexOf(ch);
    if (d < 0) throw new Error(`not a Solana address: ${address}`);
    n = n * 58n + BigInt(d);
  }
  const hex = n.toString(16);
  if (hex.length > 64) throw new Error(`not a Solana address: ${address}`);
  return `0x${hex.padStart(64, '0')}`;
}

/** 32 bytes in hex as a base58 Solana address. */
export function bytes32ToSolana(hex: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`not 32 bytes: ${hex}`);
  let n = BigInt(hex);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (let i = 2; i < 66 && hex.slice(i, i + 2) === '00'; i += 2) out = '1' + out;
  return out;
}

/** True for a base58 string that decodes to 32 bytes (a wallet, mint or program address). */
export function isSolanaAddress(s: string | null | undefined): boolean {
  if (!s || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try {
    return bytes32ToSolana(solanaToBytes32(s)) === s;
  } catch {
    return false;
  }
}

// --- The multiplier as an oracle reference ----------------------------------------------------------------------

/** An oracle reference to a mint's multiplier: `feed` is the mint as 32 bytes, `feedChain` a Solana chain. */
export const SOLANA_FEED_REF = /^0x[0-9a-fA-F]{64}$/;
export const isSolanaMultiplierRef = (f: { feed: string; feedChain: string }): boolean =>
  isSolanaChain(f.feedChain) && SOLANA_FEED_REF.test(f.feed);

/** The multiplier of an xStock as an oracle field reads it (read from the mint account, isSolanaMultiplierRef). */
export const xstockMultiplierFeed = (s: XStockSymbol, chain: string = SOLANA_DEVNET): FeedSpec => ({
  symbol: s,
  feed: solanaToBytes32(chain === SOLANA_MAINNET ? XSTOCKS[s].mainnetMint : XSTOCKS[s].mint),
  feedChain: chain,
  minPrice: MULTIPLIER_BOUNDS.min,
  maxPrice: MULTIPLIER_BOUNDS.max,
  staleness: MULTIPLIER_STALENESS,
});

// --- Reading mints over JSON-RPC --------------------------------------------------------------------------------

/** The Token-2022 program: the only owner a mint read here may have. */
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
/** How many mints one request reads (getMultipleAccounts takes up to 100). */
export const SOLANA_MINTS_PER_REQUEST = 100;

/** One request for `mints` (32-byte hex each, as in oracle references), at finalized commitment. */
export const solanaMintBody = (mints: readonly string[]): string =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'getMultipleAccounts',
    params: [mints.map(bytes32ToSolana), { encoding: 'base64', commitment: 'finalized' }],
  });

const MINT_BASE = 82; // spl-token Mint
const ACCOUNT_TYPE_AT = 165; // Token-2022 pads a mint to an account's length, then the account type
const ACCOUNT_TYPE_MINT = 1;
const EXT_TRANSFER_FEE = 1;
const EXT_TRANSFER_HOOK = 14;
const EXT_SCALED_UI_AMOUNT = 25;
const EXT_PAUSABLE = 26;

/** Standard base64 as bytes (no Buffer or atob: this runs in the CRE runtime too). */
export const base64Bytes = (s: string): Uint8Array => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = s.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let acc = 0,
    bits = 0,
    j = 0;
  for (const ch of clean) {
    const v = A.indexOf(ch);
    if (v < 0) throw new Error('bad base64');
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[j++] = (acc >> bits) & 0xff;
    }
  }
  return out;
};
/** `len` little-endian bytes at `at` as an unsigned integer. */
export const leUint = (b: Uint8Array, at: number, len: number): bigint => {
  let n = 0n;
  for (let i = len - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[at + i]);
  return n;
};

/**
 * An IEEE-754 double (8 bytes, little-endian) as a fixed-point integer with 18 decimals, rounded down, in integer
 * arithmetic only: every keeper node gets the same digits from the same bytes. Null for a negative, infinite or
 * NaN value.
 */
export function f64ToFixed18(b: Uint8Array, at = 0): bigint | null {
  const bits = leUint(b, at, 8);
  if (bits >> 63n) return null;
  const exp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  if (exp === 0x7ff) return null;
  const mant = exp === 0 ? frac : frac | (1n << 52n);
  const shift = (exp === 0 ? 1 : exp) - 1075; // value = mant x 2^shift
  const scaled = mant * 10n ** 18n;
  return shift >= 0 ? scaled << BigInt(shift) : scaled >> BigInt(-shift);
}

/** A mint account's bytes as a stock-token reading, or why it is not a mint this product can price. */
export function decodeSolanaMint(data: Uint8Array, nowSec: number): TokenReading {
  if (data.length <= ACCOUNT_TYPE_AT || data[ACCOUNT_TYPE_AT] !== ACCOUNT_TYPE_MINT || data[45] !== 1) {
    return { error: 'Solana mint: not an initialized Token-2022 mint' };
  }
  let scaled: { multiplier: bigint; pending: bigint; effectiveAt: bigint } | null = null;
  let paused = false;
  for (let i = ACCOUNT_TYPE_AT + 1; i + 4 <= data.length;) {
    const type = Number(leUint(data, i, 2));
    const len = Number(leUint(data, i + 2, 2));
    const v = i + 4;
    if (type === 0 || v + len > data.length) break;
    if (type === EXT_SCALED_UI_AMOUNT && len >= 56) {
      const multiplier = f64ToFixed18(data, v + 32);
      const pending = f64ToFixed18(data, v + 48);
      if (multiplier === null || pending === null) return { error: 'Solana mint: malformed multiplier' };
      scaled = { multiplier, pending, effectiveAt: BigInt.asIntN(64, leUint(data, v + 40, 8)) };
    } else if (type === EXT_PAUSABLE && len >= 33) {
      paused = data[v + 32] !== 0;
    } else if (type === EXT_TRANSFER_FEE) {
      return { error: 'Solana mint: has a transfer fee' };
    } else if (type === EXT_TRANSFER_HOOK && len >= 64 && data.subarray(v + 32, v + 64).some((x) => x !== 0)) {
      return { error: 'Solana mint: has a transfer hook program' };
    }
    i = v + len;
  }
  if (!scaled) return { error: 'Solana mint: no scaled UI amount (not a stock token?)' };
  // The token program applies the new multiplier from its effective time on; the reading reports the one in effect.
  const at = scaled.effectiveAt < 0n ? 0n : scaled.effectiveAt;
  const inEffect = at > 0n && BigInt(nowSec) >= at ? scaled.pending : scaled.multiplier;
  return { multiplier: inEffect.toString(), pending: scaled.pending.toString(), effectiveAt: at.toString(), paused };
}

/**
 * Decode a solanaMintBody reply for `mints`, in order. A missing account, a wrong owner or a malformed reply fails
 * only that mint, with the same text on every node.
 */
export function decodeSolanaMints(body: string, mints: readonly string[], nowSec: number): TokenReading[] {
  let parsed: { result?: { value?: unknown }; error?: { code?: number } } | null;
  try {
    parsed = JSON.parse(body);
  } catch {
    return mints.map(() => ({ error: 'Solana RPC: reply is not JSON' }));
  }
  const value = parsed?.result?.value;
  if (!Array.isArray(value) || value.length !== mints.length) {
    const code = parsed?.error?.code;
    return mints.map(() => ({ error: `Solana RPC: request refused${code !== undefined ? ` (code ${code})` : ''}` }));
  }
  return value.map((acc: { owner?: unknown; data?: unknown } | null) => {
    if (!acc) return { error: 'Solana mint: no such account' };
    if (acc.owner !== TOKEN_2022_PROGRAM) return { error: 'Solana mint: not owned by the Token-2022 program' };
    const d = acc.data;
    if (!Array.isArray(d) || typeof d[0] !== 'string' || d[1] !== 'base64') {
      return { error: 'Solana RPC: malformed account data' };
    }
    try {
      const bytes = base64Bytes(d[0]);
      if (bytes.length < MINT_BASE) return { error: 'Solana mint: account too short' };
      return decodeSolanaMint(bytes, nowSec);
    } catch {
      return { error: 'Solana RPC: malformed account data' };
    }
  });
}
