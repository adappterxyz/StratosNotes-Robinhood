/**
 * The Solana collateral vault (solana/programs/notes_vault) as the generated configs, the keeper and the app see
 * it: the deployment record (deployments/solana/<cluster>.json), what is served from it, and how the vault's
 * accounts are read over Solana JSON-RPC. Pure: no file or network access here.
 *
 * One record per Solana cluster names one home chain: the HomeGatewayV3 there, the vault program and the receipts
 * (TSLAx.sol) the gateway mints. The gateway is a second one on its home chain, next to the HomeGateway (v2) of the
 * EVM pairs (CrossChainDeployment): the keeper flushes both, and a receipt names its own gateway.
 */
import {
  collateralShortfalls,
  keeperGateways,
  XC_CHAINS,
  type KeeperGateway,
  type Shortfall,
  type VaultWatch,
} from './crosschain';
import {
  ASSET_ONLY_HOMES,
  ASSET_ONLY_SUFFIX,
  ASSET_ONLY_TOKENS,
  isAssetOnlyChain,
  type NoteChain,
} from './products/params';
import {
  base64Bytes,
  bytes32ToSolana,
  isSolanaAddress,
  leUint,
  SOLANA_RPC,
  solanaToBytes32,
  TOKEN_2022_PROGRAM,
} from './products/solana-stocks';

/** deployments/solana/<cluster>.json (written by hand from solana/scripts/vault.ts and the gateway's deployment). */
export interface SolanaDeployment {
  status?: string;
  note?: string;
  solana: {
    /** 'devnet' or 'mainnet'. */
    cluster: string;
    /** CCIP chain selector of the cluster. */
    selector: string;
    router: string;
    /** The vault program, and its PDAs: state, inbox, the token authority, the CCIP sender. */
    program: string;
    state: string;
    inbox: string;
    vault: string;
    sender: string;
    upgradeAuthority?: string;
    [k: string]: unknown;
  };
  home: {
    chain: string;
    chainId: number;
    selector: string;
    router: string;
    engine: string;
    gateway: string;
    gatewayBlock?: number;
    version: number;
    feePoolWei?: string;
    [k: string]: unknown;
  };
  /** By the token's symbol on Solana (TSLAx). */
  tokens: Record<
    string,
    {
      mint: string;
      decimals: number;
      /** The vault's per-mint account (PDA ["token", mint]) and its token account for the mint. */
      tokenConfig: string;
      vaultToken: string;
      /** The receipt on the home chain and its symbol there (TSLAx.sol). */
      receipt: string;
      receiptSymbol: string;
      [k: string]: unknown;
    }
  >;
  [k: string]: unknown;
}

/** The asset chain key of a record's cluster ('solana-devnet'). */
export const solanaChainOf = (x: SolanaDeployment): string => `solana-${x.solana.cluster}`;

/**
 * What is wrong with a Solana deployment record (empty: nothing): the cluster is an asset chain open to the home
 * chain, the home side is the directory's, addresses are well formed, and the tokens are the catalogue's (mint,
 * decimals, receipt symbol).
 */
export function checkSolanaDeployment(x: SolanaDeployment): string[] {
  const e: string[] = [];
  const asset = solanaChainOf(x);
  if (!isAssetOnlyChain(asset)) return [`${asset} is not a Solana asset chain`];
  const home = XC_CHAINS[x.home?.chain as NoteChain];
  if (!home) return [`home chain ${x.home?.chain} is not a note chain`];
  if (!ASSET_ONLY_HOMES[asset].includes(home.chain)) e.push(`${asset} is not open to notes on ${home.chain}`);
  if (x.home.chainId !== home.chainId) e.push(`home chainId ${x.home.chainId} != ${home.chainId}`);
  if (x.home.selector !== home.selector) e.push(`home selector ${x.home.selector} != ${home.selector}`);
  if (x.home.router.toLowerCase() !== home.router.toLowerCase()) e.push(`home router ${x.home.router}`);
  const addr = /^0x[0-9a-fA-F]{40}$/;
  if (!addr.test(x.home.gateway)) e.push('home gateway is not an address');
  if (!addr.test(x.home.engine)) e.push('home engine is not an address');
  if ((x.home.version ?? 0) < 3) e.push(`home gateway version ${x.home.version}: Solana needs HomeGatewayV3`);
  if (!/^\d+$/.test(x.solana.selector)) e.push('Solana selector is not a number');
  for (const k of ['router', 'program', 'state', 'inbox', 'vault', 'sender'] as const)
    if (!isSolanaAddress(x.solana[k])) e.push(`Solana ${k} is not an address`);
  const known = ASSET_ONLY_TOKENS[asset];
  for (const [sym, t] of Object.entries(x.tokens ?? {})) {
    const k = known[sym];
    if (!k) {
      e.push(`${sym} is not a token of ${asset}`);
      continue;
    }
    for (const f of ['mint', 'tokenConfig', 'vaultToken'] as const)
      if (!isSolanaAddress(t[f])) e.push(`${sym} ${f} is not a Solana address`);
    if (isSolanaAddress(t.mint) && solanaToBytes32(t.mint) !== k.address.toLowerCase())
      e.push(`${sym} mint ${t.mint} is not the catalogue's ${bytes32ToSolana(k.address)}`);
    if (t.decimals !== k.decimals) e.push(`${sym} decimals ${t.decimals} != ${k.decimals}`);
    if (!addr.test(t.receipt)) e.push(`${sym} receipt is not an address`);
    const symbol = `${k.token}.${ASSET_ONLY_SUFFIX[asset]}`;
    if (t.receiptSymbol !== symbol) e.push(`${sym} receipt symbol ${t.receiptSymbol} != ${symbol}`);
  }
  return e;
}

/** The valid records, at most one per cluster; the rest skipped with a warning. */
export function pickSolana(records: ReadonlyArray<{ file: string; data: SolanaDeployment }>): {
  sols: SolanaDeployment[];
  warnings: string[];
} {
  const sols: SolanaDeployment[] = [];
  const warnings: string[] = [];
  for (const { file, data } of records) {
    let errs: string[];
    try {
      errs = checkSolanaDeployment(data);
    } catch (err) {
      errs = [`malformed (${(err as Error).message})`];
    }
    if (errs.length) warnings.push(`${file}: skipped (${errs.join('; ')})`);
    else if (sols.some((s) => solanaChainOf(s) === solanaChainOf(data)))
      warnings.push(`${file}: skipped (another record already serves ${solanaChainOf(data)})`);
    else sols.push(data);
  }
  return { sols, warnings };
}

/** Receipt addresses by symbol (TSLAx.sol) on the home chain `key`, for its served `tokens`. */
export const solanaReceiptsOn = (sols: readonly SolanaDeployment[], key: string): Record<string, string> =>
  Object.fromEntries(
    sols
      .filter((s) => s.home.chain === key)
      .flatMap((s) => Object.values(s.tokens).map((t) => [t.receiptSymbol, t.receipt])),
  );

// --- The devnet faucet for test copies ---------------------------------------------------------------------------

/**
 * A request to the faucet for test copies (solana/scripts/faucet.ts) is one transaction: a system transfer of 1
 * lamport to the faucet's address by the wallet that pays for the transaction, with this memo naming the token.
 */
export const SOLANA_MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const SOLANA_SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const faucetMemo = (symbol: string) => `notes.markets faucet ${symbol}`;
const FAUCET_MEMO = /^notes\.markets faucet ([A-Za-z0-9]{1,12})$/;

/** The wallet and token a parsed transaction asks the faucet for, or null when it is not a request. */
export function faucetRequestOf(tx: {
  feePayer: string;
  faucet: string;
  instructions: ReadonlyArray<{ program: string; parsed?: unknown }>;
}): { wallet: string; symbol: string } | null {
  let symbol: string | null = null;
  let paid = false;
  for (const ix of tx.instructions) {
    if (ix.program === SOLANA_MEMO_PROGRAM && typeof ix.parsed === 'string') {
      const m = FAUCET_MEMO.exec(ix.parsed);
      if (m) symbol = m[1];
    } else if (ix.program === SOLANA_SYSTEM_PROGRAM && ix.parsed && typeof ix.parsed === 'object') {
      const p = ix.parsed as { type?: string; info?: { source?: string; destination?: string } };
      if (p.type === 'transfer' && p.info?.destination === tx.faucet && p.info.source === tx.feePayer) paid = true;
    }
  }
  return symbol && paid && tx.feePayer && tx.feePayer !== tx.faucet ? { wallet: tx.feePayer, symbol } : null;
}

/** What the app gets as `solana` for the home chain `key`: one entry per cluster open to it (none: empty). */
export function servedSolana(sols: readonly SolanaDeployment[], key: string) {
  return sols
    .filter((s) => s.home.chain === key)
    .map((s) => ({
      chain: solanaChainOf(s),
      rpc: SOLANA_RPC[solanaChainOf(s)],
      selector: s.solana.selector,
      router: s.solana.router,
      program: s.solana.program,
      state: s.solana.state,
      inbox: s.solana.inbox,
      vault: s.solana.vault,
      sender: s.solana.sender,
      gateway: s.home.gateway,
      homeSelector: s.home.selector,
      /** Test clusters: the address that gives test copies of the tokens to a wallet that asks (faucetMemo). */
      ...(typeof s.solana.faucet === 'string' ? { faucet: s.solana.faucet } : {}),
      tokens: Object.fromEntries(
        Object.entries(s.tokens).map(([sym, t]) => [
          sym,
          {
            mint: t.mint,
            decimals: t.decimals,
            tokenConfig: t.tokenConfig,
            vaultToken: t.vaultToken,
            receipt: t.receipt,
            receiptSymbol: t.receiptSymbol,
            ...(t.testCopy ? { testCopy: true } : {}),
          },
        ]),
      ),
    }));
}
export type ServedSolana = ReturnType<typeof servedSolana>[number];

/** The keeper's flush entry for each record's gateway (a second gateway on its home chain). */
export const solanaKeeperGateways = (
  sols: readonly SolanaDeployment[],
  creNames: Record<string, string>,
  opts: { stateBlock?: 'finalized' | 'latest' } = {},
): KeeperGateway[] => sols.flatMap((s) => keeperGateways(s, creNames, opts));

// --- The vault backing check ------------------------------------------------------------------------------------

/** One receipt and the Solana accounts that back it (CRE config `solanaVaults`). */
export interface SolanaVaultWatch {
  /** Home chain (CRE chain-selector name) and the receipt there. */
  homeChain: string;
  receipt: string;
  /** Asset chain key (solana-devnet), the vault program, the mint, and the two accounts read. */
  chain: string;
  program: string;
  mint: string;
  tokenConfig: string;
  vaultToken: string;
  label?: string;
  stateBlock?: 'finalized' | 'latest';
}

export function solanaVaultWatches(
  sols: readonly SolanaDeployment[],
  creNames: Record<string, string>,
  opts: { stateBlock?: 'finalized' | 'latest' } = {},
): SolanaVaultWatch[] {
  return sols.flatMap((s) => {
    const homeChain = creNames[s.home.chain];
    if (!homeChain) throw new Error(`no CRE chain name for ${s.home.chain}`);
    return Object.values(s.tokens).map((t) => ({
      homeChain,
      receipt: t.receipt,
      chain: solanaChainOf(s),
      program: s.solana.program,
      mint: t.mint,
      tokenConfig: t.tokenConfig,
      vaultToken: t.vaultToken,
      label: t.receiptSymbol,
      ...(opts.stateBlock ? { stateBlock: opts.stateBlock } : {}),
    }));
  });
}

/** One getMultipleAccounts request for base58 `accounts`, at finalized commitment. */
export const solanaAccountsBody = (accounts: readonly string[]): string =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'getMultipleAccounts',
    params: [accounts, { encoding: 'base64', commitment: 'finalized' }],
  });

/** The accounts a list of watches reads, in order: each watch's tokenConfig, then its vault token account. */
export const solanaVaultAccounts = (ws: readonly SolanaVaultWatch[]): string[] =>
  ws.flatMap((w) => [w.tokenConfig, w.vaultToken]);

export type SolanaVaultRead = { locked: string; vaultBalance: string } | { error: string };

const eq = (b: Uint8Array, at: number, hex32: string) => {
  for (let i = 0; i < 32; i++) if (b[at + i] !== parseInt(hex32.slice(2 + i * 2, 4 + i * 2), 16)) return false;
  return true;
};
type RpcAccount = { owner?: unknown; data?: unknown } | null;
const bytesOf = (acc: RpcAccount, owner: string): Uint8Array | string => {
  if (!acc) return 'no such account';
  if (acc.owner !== owner) return 'wrong owner';
  const d = acc.data;
  if (!Array.isArray(d) || typeof d[0] !== 'string' || d[1] !== 'base64') return 'malformed account data';
  try {
    return base64Bytes(d[0]);
  } catch {
    return 'malformed account data';
  }
};

/**
 * Decode a solanaAccountsBody(solanaVaultAccounts(ws)) reply: per watch, what the vault says is locked (TokenConfig:
 * 8-byte discriminator, mint, allowed, locked u64) and what its token account holds (spl Account: mint, owner,
 * amount u64). An account that is missing, owned by another program or for another mint fails only its watch, with
 * the same text on every node.
 */
export function decodeSolanaVault(body: string, ws: readonly SolanaVaultWatch[]): SolanaVaultRead[] {
  let parsed: { result?: { value?: unknown }; error?: { code?: number } } | null;
  try {
    parsed = JSON.parse(body);
  } catch {
    return ws.map(() => ({ error: 'Solana RPC: reply is not JSON' }));
  }
  const value = parsed?.result?.value;
  if (!Array.isArray(value) || value.length !== ws.length * 2) {
    const code = parsed?.error?.code;
    return ws.map(() => ({ error: `Solana RPC: request refused${code !== undefined ? ` (code ${code})` : ''}` }));
  }
  return ws.map((w, i) => {
    const mint = solanaToBytes32(w.mint);
    const cfg = bytesOf(value[i * 2] as RpcAccount, w.program);
    if (typeof cfg === 'string') return { error: `Solana vault: token config ${cfg}` };
    if (cfg.length < 49 || !eq(cfg, 8, mint)) return { error: 'Solana vault: token config is for another mint' };
    const acc = bytesOf(value[i * 2 + 1] as RpcAccount, TOKEN_2022_PROGRAM);
    if (typeof acc === 'string') return { error: `Solana vault: token account ${acc}` };
    if (acc.length < 72 || !eq(acc, 0, mint)) return { error: 'Solana vault: token account is for another mint' };
    return { locked: leUint(cfg, 41, 8).toString(), vaultBalance: leUint(acc, 64, 8).toString() };
  });
}

/**
 * Shortfalls of Solana-backed receipts, as for an EVM vault: the vault's token account must hold what it says is
 * locked, and the receipts outstanding at home must not exceed it. (In flight both ways, locked runs ahead of the
 * receipts: a lock is counted on Solana before the receipts mint, a release burns them before the vault pays out.)
 */
export function solanaShortfalls(
  rows: ReadonlyArray<{ watch: SolanaVaultWatch; read: SolanaVaultRead; receiptsOutstanding: bigint }>,
): Shortfall[] {
  return collateralShortfalls(
    rows.flatMap(({ watch, read, receiptsOutstanding }) =>
      'error' in read
        ? []
        : [
            {
              watch: {
                homeChain: watch.homeChain,
                receipt: watch.receipt,
                assetChain: watch.chain,
                vault: watch.vaultToken,
                token: watch.mint,
                label: watch.label,
              } satisfies VaultWatch,
              locked: BigInt(read.locked),
              unclaimedTotal: 0n,
              vaultBalance: BigInt(read.vaultBalance),
              receiptsOutstanding,
            },
          ],
    ),
  );
}

// --- The inbox (releases received from the gateway, waiting to be paid out) --------------------------------------

export interface SolanaInboxEntry {
  index: number;
  /** The release id (HomeGatewayV3.releaseId), 32 bytes hex. */
  id: `0x${string}`;
  /** Recipient wallet and mint, base58. */
  to: string;
  mint: string;
  amount: bigint;
  settled: boolean;
}

/** The inbox account's entries (8-byte discriminator, next u8, a vector of 105-byte entries). */
export function decodeSolanaInbox(data: Uint8Array): SolanaInboxEntry[] {
  if (data.length < 13) return [];
  const n = Number(leUint(data, 9, 4));
  const hex = (at: number) =>
    `0x${Array.from(data.subarray(at, at + 32), (b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
  const out: SolanaInboxEntry[] = [];
  for (let i = 0; i < n && 13 + (i + 1) * 105 <= data.length; i++) {
    const at = 13 + i * 105;
    out.push({
      index: i,
      id: hex(at),
      to: bytes32ToSolana(hex(at + 32)),
      mint: bytes32ToSolana(hex(at + 64)),
      amount: leUint(data, at + 96, 8),
      settled: data[at + 104] === 1,
    });
  }
  return out;
}
