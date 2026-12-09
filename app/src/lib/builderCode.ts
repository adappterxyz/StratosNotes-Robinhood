/**
 * Base builder code (ERC-8021) for transactions a wallet sends from this app on a Base chain: the suffix and the
 * project's code live in @sn/core (`builder-code.ts`). VITE_BUILDER_CODE at build time replaces the code; set it to
 * an empty string to send none.
 */
import { BASE_BUILDER_CODE, builderSuffixFor as suffixFor } from '@sn/core';
import type { Hex } from 'viem';

export { BUILDER_CODE_CHAINS, builderCodeSuffix } from '@sn/core';

/** The suffix for transactions on `chainId`, or undefined: the chain is not a Base chain, or the code is empty. */
export function builderSuffixFor(
  chainId: number,
  code: string = import.meta.env.VITE_BUILDER_CODE ?? BASE_BUILDER_CODE,
): Hex | undefined {
  return suffixFor(chainId, code);
}
