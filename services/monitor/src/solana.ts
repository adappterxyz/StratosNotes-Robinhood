/**
 * What the monitor reads from Solana itself, per mint, over JSON-RPC.
 *
 *  - The mint account: supply, mint and freeze authorities, and for Token-2022 mints the extensions that let the
 *    issuer act on a holder's tokens (permanent delegate, pause, transfer hook) or rescale balances (scaled UI
 *    amount). A collateral taker needs to know these; a price feed does not show them.
 *  - The stock tokens actually sitting in the main pool: the token accounts the pool owns for this mint. That is the
 *    most that can be bought from that pool, read from chain state and not from an indexer.
 */

export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

export interface MintControls {
  program: 'spl-token' | 'token-2022' | 'other';
  decimals: number;
  /** Whole tokens. */
  supply: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** May move or burn any holder's tokens. */
  permanentDelegate: string | null;
  /** May stop all transfers; `paused` is the current state. */
  pauseAuthority: string | null;
  paused: boolean | null;
  /** A program run on every transfer, if set. */
  transferHook: string | null;
  /** Balances are shown multiplied by this (stock splits, dividends); 1 when unset. */
  uiMultiplier: number | null;
  slot: number;
}

export interface PoolInventory {
  pool: string;
  /** Whole stock tokens held by the pool. */
  tokens: number;
  accounts: number;
}

type Rpc = <T>(method: string, params: unknown[]) => Promise<T>;

export function rpcOf(url: string, f: typeof fetch = (...a) => fetch(...a)): Rpc {
  return async <T>(method: string, params: unknown[]) => {
    const res = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const j = (await res.json()) as { result?: T; error?: { message?: string } };
    if (j.error || j.result === undefined) throw new Error(`Solana RPC ${method}: ${j.error?.message ?? res.status}`);
    return j.result;
  };
}

export async function mintControls(rpc: Rpc, mint: string): Promise<MintControls> {
  const r = await rpc<{ context: { slot: number }; value: RawAccount | null }>('getAccountInfo', [
    mint,
    { encoding: 'jsonParsed' },
  ]);
  const info = r.value?.data?.parsed?.info;
  if (!r.value || !info) throw new Error(`Solana RPC: ${mint} is not a token mint`);
  const ext = (name: string) => info.extensions?.find((e) => e.extension === name)?.state ?? null;
  const pausable = ext('pausableConfig');
  const scaled = ext('scaledUiAmountConfig');
  const hook = ext('transferHook');
  const program = r.value.data.program === 'spl-token-2022' ? 'token-2022' : r.value.data.program === 'spl-token' ? 'spl-token' : 'other';
  return {
    program,
    decimals: info.decimals,
    supply: Number(info.supply) / 10 ** info.decimals,
    mintAuthority: info.mintAuthority ?? null,
    freezeAuthority: info.freezeAuthority ?? null,
    permanentDelegate: (ext('permanentDelegate')?.delegate as string | undefined) ?? null,
    pauseAuthority: (pausable?.authority as string | undefined) ?? null,
    paused: pausable ? Boolean(pausable.paused) : null,
    transferHook: (hook?.programId as string | undefined) ?? null,
    uiMultiplier: scaled ? Number(scaled.multiplier) : null,
    slot: r.context.slot,
  };
}

/** The stock tokens held in the token accounts `pool` owns for `mint`. */
export async function poolInventory(rpc: Rpc, pool: string, mint: string): Promise<PoolInventory> {
  const r = await rpc<{ value: { account: { data: { parsed: { info: { tokenAmount: { uiAmount: number | null } } } } } }[] }>(
    'getTokenAccountsByOwner',
    [pool, { mint }, { encoding: 'jsonParsed' }],
  );
  return {
    pool,
    tokens: r.value.reduce((a, v) => a + (v.account.data.parsed.info.tokenAmount.uiAmount ?? 0), 0),
    accounts: r.value.length,
  };
}

interface RawAccount {
  data: {
    program: string;
    parsed?: {
      info?: {
        decimals: number;
        supply: string;
        mintAuthority?: string | null;
        freezeAuthority?: string | null;
        extensions?: { extension: string; state?: Record<string, unknown> }[];
      };
    };
  };
}
