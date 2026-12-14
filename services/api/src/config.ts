/**
 * API configuration (a JSON file, with secrets from the environment only).
 *
 * {
 *   "allowedOrigins": ["https://notes.markets"],
 *   "trustProxy": true,                       // take the client IP from X-Forwarded-For (behind a load balancer)
 *   "chains": [{ "key": "robinhood-testnet", "rpc": "https://…", "engine": "0x…", "lens": "0x…", "fromBlock": 123,
 *                "stablecoin": { "symbol": "USDG", "address": "0x…", "decimals": 6 },   // USDC on base-sepolia
 *                "faucet": { "token": "0x…", "amount": "2000" } }],     // dev chains only: mints a MockERC20
 *   "ai": true                                 // needs CF_ACCOUNT_ID and CF_AI_TOKEN in the environment
 * }
 */
import { z } from 'zod';

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

/**
 * Cross-chain collateral (docs/CROSS-CHAIN.md), passed to the app as is. scripts/server-config.ts serves each note
 * chain that has a home gateway as role 'home' (its gateway and the vault on the other chain, with the receipts);
 * 'asset' (a vault's own chain) is still accepted from older configs.
 */
const CrossChainCfg = z.object({
  role: z.enum(['home', 'asset']),
  router: addr,
  selector: z.string().regex(/^\d+$/),
  gateway: addr.optional(),
  vault: addr.optional(),
  home: z.object({ chain: z.string(), gateway: addr, selector: z.string() }).optional(),
  remotes: z
    .array(
      z.object({
        chain: z.string(),
        selector: z.string(),
        vault: addr,
        receipts: z.record(
          z.object({
            receipt: addr,
            token: addr,
            decimals: z.number().int(),
            valuedAs: z.string().nullable(),
            note: z.string().optional(),
          }),
        ),
      }),
    )
    .optional(),
});

const sol = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
/** Investing from Solana in a chain's notes (core servedSolanaAccess): the program there and the chain's hub. */
const SolanaAccessCfg = z.object({
  chain: z.string(),
  rpc: z.string().url(),
  selector: z.string().regex(/^\d+$/),
  router: sol,
  program: sol,
  state: sol,
  inbox: sol,
  vault: sol,
  sender: sol,
  cashMint: sol,
  cashDecimals: z.number().int(),
  cashSymbol: z.string(),
  homeSelector: z.string().regex(/^\d+$/),
  /** The program's first home: its accounts have no home in their addresses. */
  firstHomeSelector: z.string().regex(/^\d+$/),
  gateway: addr,
  hub: addr,
  /** Empty: no route to Solana, claims are paid on the home chain. */
  route: z.union([addr, z.literal('')]),
  cash: addr,
  routeFee: z.string().regex(/^\d+$/),
  hubBlock: z.number().int(),
});
const SolanaCfg = z.object({
  chain: z.string(),
  rpc: z.string().url(),
  selector: z.string().regex(/^\d+$/),
  router: sol,
  program: sol,
  state: sol,
  inbox: sol,
  vault: sol,
  sender: sol,
  gateway: addr,
  homeSelector: z.string().regex(/^\d+$/),
  tokens: z.record(
    z.object({
      mint: sol,
      decimals: z.number().int(),
      tokenConfig: sol,
      vaultToken: sol,
      receipt: addr,
      receiptSymbol: z.string(),
    }),
  ),
  /** Investing from this cluster (docs/SOLANA.md part 2): the notes_access program there, the hub at home. */
  access: SolanaAccessCfg.optional(),
});

/**
 * An earlier engine on the chain whose notes stay on it (FlowEngine v3 next to v4; docs/ERC20-NOTES.md §8). The
 * app reads and acts on those notes with this engine's address, lens and ABI version; new issuance goes to the
 * chain's current engine. `tokens` are the symbols that differ for its notes (its cross-chain receipts), and
 * `crossChain` its own gateway–vault pair, through which its collateral is still released.
 */
export const LegacyEngineCfg = z.object({
  engine: addr,
  lens: addr,
  fromBlock: z.number().int().nonnegative().default(0),
  version: z.number().int().positive(),
  tokens: z.record(addr).default({}),
  crossChain: CrossChainCfg.optional(),
});
export type LegacyEngineCfg = z.infer<typeof LegacyEngineCfg>;

export const ChainCfg = z.object({
  key: z.string().regex(/^[a-z0-9-]{1,40}$/),
  /** The RPC the app's wallet and reads use (public). */
  rpc: z.string().url(),
  engine: addr,
  lens: addr,
  fromBlock: z.number().int().nonnegative().default(0),
  stablecoin: z.object({ symbol: z.string(), address: addr, decimals: z.number().int().min(0).max(36) }),
  /** Dev chains only: the API mints this MockERC20 to callers (the key comes from FAUCET_KEY). */
  faucet: z.object({ token: addr, amount: z.string().regex(/^\d+$/) }).optional(),
  /** The retired notes.markets TokenFaucet (optional; scripts/server-config.ts no longer writes it). `tokens`: the
   * chain's real tokens by symbol (USDG or USDC, WETH, Robinhood's stock tokens), and the receipts of collateral
   * locked on the other chain (TSLA.rh on Base, USDC.base on Robinhood Chain) once its gateway is deployed. */
  tokenFaucet: addr.optional(),
  tokens: z.record(addr).default({}),
  /**
   * Cross-chain collateral (docs/CROSS-CHAIN.md), passed to the app as is: on the home chain the gateway and each
   * asset chain's vault and receipts; on an asset chain its vault and the home gateway.
   */
  crossChain: CrossChainCfg.optional(),
  /** Collateral locked on Solana (docs/SOLANA.md), passed to the app as is: per cluster, the vault program and its
   * accounts there, and this chain's HomeGatewayV3 and receipts (core servedSolana). */
  solana: z.array(SolanaCfg).default([]),
  /** Investing from Solana in this chain's notes, per cluster: one program there serves several chains. */
  solanaAccess: z.array(SolanaAccessCfg).default([]),
  /** Earlier engines on this chain, oldest first. */
  legacyEngines: z.array(LegacyEngineCfg).default([]),
  /** Earlier gateway–vault pairs of the CURRENT engine (replaced by a newer pair): receipts still held in wallets
   * redeem through their own gateway. */
  previousCrossChain: z.array(CrossChainCfg).default([]),
});
export type ChainCfg = z.infer<typeof ChainCfg>;

export const ApiConfig = z.object({
  allowedOrigins: z.array(z.string().url()).default([]),
  trustProxy: z.boolean().default(false),
  chains: z.array(ChainCfg),
  ai: z.boolean().default(false),
  limits: z
    .object({
      readsPerMinute: z.number().default(600),
      aiPerHour: z.number().default(60),
      templatesPerHour: z.number().default(20),
      faucetPerHour: z.number().default(6),
      streamsPerIp: z.number().default(10),
    })
    .default({}),
});
export type ApiConfig = z.infer<typeof ApiConfig>;
