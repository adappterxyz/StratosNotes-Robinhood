import { describe, expect, it } from 'vitest';
import mints from './fixtures/solana-mints.json';
import {
  bytes32ToSolana,
  decodeSolanaMint,
  decodeSolanaMints,
  f64ToFixed18,
  isSolanaAddress,
  isSolanaMultiplierRef,
  solanaMintBody,
  solanaToBytes32,
  SOLANA_DEVNET,
  xstockMultiplierFeed,
  XSTOCKS,
} from '../src/products/solana-stocks';
import { corporateActionHold, tokenMultiplier } from '../src/keeper';
import { compileTemplate } from '../src/templates';
import { instantiateProduct } from '../src/products/instantiate';
import { rhMultiplierFeed } from '../src/products/robinhood-tokens';
import {
  assetOnlyCollateralChains,
  collateralChoices,
  collateralFeed,
  collateralMultiplierFeed,
  collateralRefMultiplierFeed,
  EXAMPLE_PRODUCTS,
  FEEDS,
  receiptAssetChain,
  receiptChain,
  RECEIPTS,
  remoteCollateralChains,
  remoteCollateralOf,
  validateProductParams,
  type ProductParams,
  DEFAULT_HAIRCUT,
  toChain,
} from '../src/products/params';

const NOW = 1_796_000_000;
const f64 = (x: number) => new Uint8Array(new Float64Array([x]).buffer);
const reply = (...accounts: unknown[]) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: accounts } });
const bytes = (b64: string) => Uint8Array.from(Buffer.from(b64, 'base64'));
/** The devnet mint with its scaled UI amount config replaced. */
function withConfig(multiplier: number, effectiveAt: number, pending: number): Uint8Array {
  const b = bytes(mints.devnet.data[0]);
  const v = 166 + 4 + 32; // account type, TLV header, authority
  b.set(f64(multiplier), v);
  new DataView(b.buffer).setBigInt64(v + 8, BigInt(effectiveAt), true);
  b.set(f64(pending), v + 16);
  return b;
}

describe('Solana addresses', () => {
  it('converts base58 to 32 bytes and back', () => {
    const mint = XSTOCKS.TSLAx.mint;
    expect(solanaToBytes32(mint)).toBe('0x333736a84c577a72ebd19bc6aec59ff8e34ef003bdb6a8d3afd2149790c45f78');
    expect(bytes32ToSolana(solanaToBytes32(mint))).toBe(mint);
    expect(bytes32ToSolana(`0x${'00'.repeat(32)}`)).toBe('11111111111111111111111111111111');
    expect(solanaToBytes32('11111111111111111111111111111111')).toBe(`0x${'00'.repeat(32)}`);
  });
  it('tells a Solana address from other strings', () => {
    expect(isSolanaAddress(XSTOCKS.TSLAx.mainnetMint)).toBe(true);
    expect(isSolanaAddress('0x298afB9424188C7eA7c01556D8CAE6ff4768de0a')).toBe(false);
    expect(isSolanaAddress('not-an-address')).toBe(false);
    expect(isSolanaAddress(undefined)).toBe(false);
    expect(() => solanaToBytes32('0OIl')).toThrow();
  });
});

describe('f64ToFixed18', () => {
  it('is exact for values a double holds exactly, and rounds down otherwise', () => {
    expect(f64ToFixed18(f64(1))).toBe(10n ** 18n);
    expect(f64ToFixed18(f64(0.5))).toBe(5n * 10n ** 17n);
    expect(f64ToFixed18(f64(3))).toBe(3n * 10n ** 18n);
    expect(f64ToFixed18(f64(0))).toBe(0n);
    // 1.1 as a double is 1.100000000000000088817841970012523…
    expect(f64ToFixed18(f64(1.1))).toBe(1_100_000_000_000_000_088n);
    expect(f64ToFixed18(f64(1.0031))! / 10n ** 12n).toBe(1_003_100n);
  });
  it('refuses values that are not a multiplier', () => {
    expect(f64ToFixed18(f64(-1))).toBeNull();
    expect(f64ToFixed18(f64(Infinity))).toBeNull();
    expect(f64ToFixed18(f64(NaN))).toBeNull();
  });
});

describe('reading a mint', () => {
  it('reads the test copy on devnet and the real TSLAx on mainnet the same way', () => {
    const feed = xstockMultiplierFeed('TSLAx');
    const [dev, main] = decodeSolanaMints(reply(mints.devnet, mints.mainnet), [feed.feed, feed.feed], NOW);
    expect(dev).toEqual({ multiplier: `${10n ** 18n}`, pending: `${10n ** 18n}`, effectiveAt: '0', paused: false });
    expect(main).toEqual(dev);
    expect(tokenMultiplier(dev, NOW)).toBe(tokenMultiplier(main, NOW));
  });
  it('asks for the mints by their base58 address, finalized', () => {
    const body = JSON.parse(solanaMintBody([xstockMultiplierFeed('TSLAx').feed]));
    expect(body.method).toBe('getMultipleAccounts');
    expect(body.params[0]).toEqual([XSTOCKS.TSLAx.mint]);
    expect(body.params[1]).toEqual({ encoding: 'base64', commitment: 'finalized' });
  });
  it('reports the multiplier in effect and holds around a change', () => {
    const before = decodeSolanaMint(withConfig(1, NOW + 10_000, 2), NOW);
    expect(before).toMatchObject({ multiplier: `${10n ** 18n}`, pending: `${2n * 10n ** 18n}` });
    expect(corporateActionHold(before, NOW)).toBeNull();
    const after = decodeSolanaMint(withConfig(1, NOW - 10_000, 2), NOW);
    expect(after).toMatchObject({ multiplier: `${2n * 10n ** 18n}` });
    expect(corporateActionHold(after, NOW)).toBeNull();
    // Within the hour around the change no price is taken.
    expect(corporateActionHold(decodeSolanaMint(withConfig(1, NOW + 60, 2), NOW), NOW)).toMatch(/takes effect/);
    expect(corporateActionHold(decodeSolanaMint(withConfig(1, NOW - 60, 2), NOW), NOW)).toMatch(/took effect/);
  });
  it('holds while the issuer has paused the token', () => {
    const b = bytes(mints.mainnet.data[0]);
    // Find the pausable extension (type 26) and set its flag.
    let i = 166;
    for (;;) {
      const type = b[i] | (b[i + 1] << 8);
      const len = b[i + 2] | (b[i + 3] << 8);
      if (type === 26) {
        b[i + 4 + 32] = 1;
        break;
      }
      i += 4 + len;
    }
    const r = decodeSolanaMint(b, NOW);
    expect(r).toMatchObject({ paused: true });
    expect(corporateActionHold(r, NOW)).toMatch(/paused/);
  });
  it('fails one mint without failing the others', () => {
    const feed = xstockMultiplierFeed('TSLAx').feed;
    const r = decodeSolanaMints(
      reply(null, { ...mints.devnet, owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }, mints.devnet),
      [feed, feed, feed],
      NOW,
    );
    expect(r[0]).toEqual({ error: 'Solana mint: no such account' });
    expect(r[1]).toEqual({ error: 'Solana mint: not owned by the Token-2022 program' });
    expect('multiplier' in r[2]).toBe(true);
  });
  it('gives every node the same error for a refused or malformed reply', () => {
    const feed = xstockMultiplierFeed('TSLAx').feed;
    expect(decodeSolanaMints('<html>', [feed], NOW)).toEqual([{ error: 'Solana RPC: reply is not JSON' }]);
    expect(decodeSolanaMints('{"error":{"code":429}}', [feed], NOW)).toEqual([
      { error: 'Solana RPC: request refused (code 429)' },
    ]);
    expect(decodeSolanaMints(reply({ owner: mints.devnet.owner, data: ['AAAA', 'base64'] }), [feed], NOW)).toEqual([
      { error: 'Solana mint: account too short' },
    ]);
    // A token account, or a mint with no multiplier, is not a stock token.
    const plain = bytes(mints.devnet.data[0]).slice(0, 166);
    expect(decodeSolanaMint(plain, NOW)).toEqual({ error: 'Solana mint: no scaled UI amount (not a stock token?)' });
  });
});

describe('the multiplier reference', () => {
  it('is recognised by its chain and 32-byte form', () => {
    const f = xstockMultiplierFeed('TSLAx');
    expect(f.feedChain).toBe(SOLANA_DEVNET);
    expect(isSolanaMultiplierRef(f)).toBe(true);
    expect(isSolanaMultiplierRef({ feed: f.feed, feedChain: 'ethereum-mainnet' })).toBe(false);
    expect(
      isSolanaMultiplierRef({ feed: '0x322F0929c4625eD5bAd873c95208D54E1c003b2d', feedChain: SOLANA_DEVNET }),
    ).toBe(false);
  });
});

describe('an xStock as collateral for a Base note', () => {
  const p: ProductParams = {
    ...EXAMPLE_PRODUCTS.phoenix,
    chain: 'base-sepolia',
    collateralChain: SOLANA_DEVNET,
    collateral: [{ symbol: 'TSLAx', haircutPct: 60 }],
  };

  it('is offered only where a gateway is wired to Solana, as the receipt TSLAx.sol', () => {
    expect(assetOnlyCollateralChains('base-sepolia')).toEqual([SOLANA_DEVNET]);
    expect(assetOnlyCollateralChains('robinhood-testnet')).toEqual([]);
    // Solana is never a note chain, nor one of the note chains collateral is locked on.
    expect(remoteCollateralChains('base-sepolia')).toEqual(['robinhood-testnet', 'bnb-testnet']);
    expect(collateralChoices(p).filter((c) => c.token)).toEqual([{ symbol: 'TSLAx', token: 'TSLAx.sol' }]);
    expect(validateProductParams(p)).toEqual([]);
    expect(RECEIPTS['TSLAx.sol']).toMatchObject({ homes: ['base-sepolia'], asset: SOLANA_DEVNET, symbol: 'TSLAx' });
    expect(receiptAssetChain('TSLAx.sol')).toBe(SOLANA_DEVNET);
    expect(receiptAssetChain('TSLA.rh')).toBe('robinhood-testnet');
    expect(receiptChain('TSLAx.sol')).toBeNull();
    expect(remoteCollateralOf(p)?.TSLAx?.locked.xstock?.mint).toBe(XSTOCKS.TSLAx.mint);
  });

  it('becomes the collateral when cash-backed terms are moved to Solana, and cash again when moved back', () => {
    const cash: ProductParams = { ...p, collateralChain: undefined, collateral: [{ symbol: 'USD', haircutPct: 100 }] };
    const moved = toChain({ ...cash, collateralChain: SOLANA_DEVNET }, 'base-sepolia');
    expect(moved.collateralChain).toBe(SOLANA_DEVNET);
    expect(moved.collateral).toEqual([{ symbol: 'TSLAx', haircutPct: DEFAULT_HAIRCUT.TSLAx }]);
    expect(validateProductParams(moved)).toEqual([]);
    const { collateralChain: _held, ...rest } = moved;
    void _held;
    expect(toChain(rest, 'base-sepolia').collateral).toEqual([{ symbol: 'USD', haircutPct: 100 }]);
  });

  it('cannot be pledged into a note, or locked for a chain with no gateway to Solana', () => {
    expect(validateProductParams({ ...p, collateralChain: undefined }).join(' ')).toMatch(/no TSLAx token to pledge/);
    expect(validateProductParams({ ...p, chain: 'robinhood-testnet' }).join(' ')).toMatch(
      /can't hold collateral on Solana devnet/,
    );
  });

  it('is valued as the share price x the mint multiplier / the multiplier in the share feed', () => {
    expect(collateralFeed('TSLAx')).toEqual(FEEDS.TSLA);
    expect(isSolanaMultiplierRef(collateralMultiplierFeed('TSLAx')!)).toBe(true);
    expect(collateralRefMultiplierFeed('TSLAx')).toEqual(rhMultiplierFeed('TSLA'));
    const xml = instantiateProduct(p).bpmnXml;
    expect(xml).toContain(FEEDS.TSLA.feed);
    expect(xml).toContain(xstockMultiplierFeed('TSLAx').feed);
    expect(xml).toContain(rhMultiplierFeed('TSLA').feed);
    // The definition compiles: the 32-byte mint reference is a valid oracle feed.
    expect(compileTemplate({ product: p }).hash.length).toBe(32);
  });
});
