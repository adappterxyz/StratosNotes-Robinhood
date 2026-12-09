/**
 * Base builder code (ERC-8021): a short id from dashboard.base.org, appended to the calldata of every transaction
 * notes.markets sends on a Base chain (the app through the user's wallet, the issuer bot, the hub and keeper
 * scripts), so Base can attribute the activity to the project. Contracts ignore the extra bytes.
 */

/** notes.markets' builder code. Public: it is written on-chain at the end of each transaction's calldata. */
export const BASE_BUILDER_CODE = 'bc_ek66jx54';

/** Base mainnet and Base Sepolia: the chains whose transactions carry the code. */
export const BUILDER_CODE_CHAINS: readonly number[] = [8453, 84532];

/** Sixteen bytes of 0x8021 repeated: marks calldata that ends in an ERC-8021 suffix. */
const ERC_8021_MARKER = '8021'.repeat(8);

/**
 * The ERC-8021 suffix (schema 0, the canonical registry) for a builder code: the code in ASCII, its length, the
 * schema id, the marker (read from the end of the calldata backwards). Throws on a code the format cannot carry.
 */
export function builderCodeSuffix(code: string): `0x${string}` {
  if (!/^[\x21-\x7e]{1,255}$/.test(code) || code.includes(','))
    throw new Error(`Not a builder code: ${JSON.stringify(code)}`);
  const ascii = [...code].map((ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  return `0x${ascii}${code.length.toString(16).padStart(2, '0')}00${ERC_8021_MARKER}`;
}

/**
 * The suffix for transactions on `chainId`, or undefined when the chain is not a Base chain or `code` is empty.
 * `code` defaults to notes.markets' own; pass '' to send no code.
 */
export function builderSuffixFor(chainId: number, code: string = BASE_BUILDER_CODE): `0x${string}` | undefined {
  const c = code.trim();
  if (!c || !BUILDER_CODE_CHAINS.includes(chainId)) return undefined;
  return builderCodeSuffix(c);
}
